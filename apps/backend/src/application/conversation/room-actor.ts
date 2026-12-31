import type { PrivateJudgement } from "../../domain/room-knowledge.js";
import { judgementInstruction } from "./room-private-judgement.js";
import { publishedForHistory } from "../../domain/room-observation.js";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { sharedWith, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { BehaviorContextFactory } from "../memory/behavior-context-factory.js";
import type { SpritePerformance } from "../../domain/appearance.js";
import { AppError, ToolBackgroundedError } from "../../domain/errors.js";
import { randomUUID } from "node:crypto";
import type { ConversationContext } from "./conversation-internal-types.js";
import { TaskLifecycle, type RoomTaskAnchor, type TaskResourceGrants } from "./task-lifecycle.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { turnCheckpoints, turnHost } from "./turn-host.js";
import { readWebHistoryProjection } from "../../storage/conversation/web-reading.js";
import { findAgentEvidence } from "./conversation-history.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { statedRoomTime } from "../../domain/player-input.js";
import type { MessageChannel } from "../../domain/conversation-records.js";
import type { RoomWorldbookRef } from "../../domain/room-worldbook.js";
import { worldbookEntryKey, type WorldbookSource } from "../../domain/worldbook.js";
import { considerPrivateMemory } from "../memory/room-private-memory.js";
import { peerContext } from "../memory/peer-memory.js";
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
import { roomTurnWorldbook } from "./room-worldbook.js";
import { recentPeerReplies, roomProposalView, roomStoryBeat, roomStoryDirection, roomStoryProgress } from "./room-story.js";
import { repeatedBehavior } from "../../domain/room-behavior.js";
import { roomRecallEvidence, type EarlierRoomLines } from "./room-recollections.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { loadAgentTools } from "./agent-tools.js";
import { attachToolImages } from "./tool-image-projection.js";
import type { RoomPublicationPort, RoomPublishedSegment, RoomTurn, RoomSeat } from "../../domain/room-turn.js";
import { RoomSegmentStream, type RoomDirective } from "./room-publication.js";
import type { ModelMessage } from "../../domain/model.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import {
  actorScene, appendRoomArrival, castName, namedRoomScene, resumeRoomScene, updateRoomLedger, publicRoomLedger,
  witnessedRoomPatch, roomPhoneSceneHint, type RoomLedger,
} from "./room-ledger.js";
import { roomOwnSpeech } from "../../domain/room-interaction.js";
import { afterRoomVocative, playerLineForActor } from "./room-address.js";
import { asksAboutOutcome, startsLaterScene } from "./dialogue-continuity.js";
import type { GoalEvidenceContext } from "../../domain/goal-evidence.js";
import { appendTurnBlock } from "./roleplay/context/context-assembler.js";

export const ROOM_STAGE_HISTORY_LIMIT = 80;
const beatLabels = { answer:"回应问题",challenge:"提出疑问",support:"回应支持的理由",counter:"指出不同意见",
  mediate:"协调分歧",clarify:"澄清",act:"以行动接续",return:"回应同伴刚才的交接",yield:"" };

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
  channel?: MessageChannel;
  tail?: RoomPublishedSegment[];
  pendingTask?: RoomTaskAnchor;
  ledger?: RoomLedger;
  text: string;
  directives: RoomDirective[];
  spritePerformances?: Record<string, SpritePerformance>;
  seat?: RoomSeat;
  /** 本棒共享地点或个人世界书是否实际消耗了语义联想额度。 */
  associationUsed?: boolean;
}
export interface RoomActorInput {
  sharedPlace?: import("../../domain/room-environment-anchor.js").SharedPlaceActivation | undefined;
  environment?: ReturnType<typeof import("../../domain/room-environment-anchor.js").publicEnvironment>;
  premise?: string;
  sharedWorldbook?: RoomWorldbookRef | null;
  /** 仅绑定发言角色本人的模型，不使用导演资源。 */
  considerPrivate?: (system: string, content: string) => Promise<string>;
  privateAudienceCurrent?: () => boolean;
  constraints?: readonly PrivateJudgement[];
  checkDisclosure?: (text?: string) => void;
  canUsePlan?: (sourceId: string) => boolean;
  privateStoryTime?: string;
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
  readEarlier?: EarlierRoomLines;
  continuity?: string;
  coverage?: import("../../domain/room-continuity.js").SummaryCoverage;
  hasEarlierSpeech?: () => boolean;
  readProposals?: (sequences: readonly number[]) => readonly RoomTurn[];
  replySource?: RoomTurn;
  signal: AbortSignal;
  releaseSlot(): void;
  reclaimSlot(): Promise<void>;
}
function witnessed(input: RoomActorInput, t: RoomTurn) {
  return t.seq < input.turn.seq && publishedForHistory(t) && t.audienceSnapshot?.playerWitnessed !== false &&
    t.witnesses.includes(input.seat.roleId) && sharedWith(t.witnesses, input.turn.witnesses) &&
    (t.turnId !== input.turn.replyToTurnId || t.revision === (input.turn.replyToRevision ?? 1));
}

function permittedSummary(seat: RoomSeat, turn: RoomTurn) {
  return !isRoomSummaryHiddenByWitness(seat, turn) ? seat.summary : undefined;
}

export function deliverableRoomSummary({ seat, turn, coverage, constraints }: Pick<RoomActorInput,
  "seat" | "turn" | "coverage" | "constraints">) {
  if (constraints?.some(c => c === "do_not_reaffirm" || c === "do_not_reoffer")) return;
  const summary = permittedSummary(seat, turn);
  const through = summary ? seat.summarizedThrough ?? 0 : 0;
  if (coverage?.summary && coverage.through > through && coverage.through < turn.seq)
    return { summary: coverage.summary, through: coverage.through };
  return summary ? { summary, through } : undefined;
}

/** 短暂离场回来后，最近的共同原件里通常已有同一批听众的进度。
 * 只取本人已封存发言中的摘要和游标，不把旧阶段、衣着、场景或暂存草稿带回现在。 */
function resumeSummary(seat: RoomSeat, turn: RoomTurn, history: readonly RoomTurn[]) {
  if (seat.summary && !isRoomSummaryHiddenByWitness(seat, turn)) return;
  for (let i = history.length - 1; i >= 0; i--) {
    const source = history[i]!;
    if (source.kind !== "role" || source.speakerRoleId !== seat.roleId || !source.sealed) continue;
    const saved = source.seatSnapshot;
    if (!saved || saved.roleId !== seat.roleId || !saved.summary || !saved.summaryWitnessIds ||
        !saved.summarizedThrough || saved.summarizedThrough >= source.seq || isRoomSummaryHiddenByWitness(saved, turn)) continue;
    seat.summary = saved.summary;
    seat.summaryEpoch = saved.summaryEpoch ?? 0;
    seat.summaryWitnessIds = [...saved.summaryWitnessIds];
    seat.summarizedThrough = saved.summarizedThrough;
    return;
  }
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
  const scene = t.channel === "phone" ? undefined : (t.afterLedger ?? t.before?.ledger)?.timeAndScene;
  const content = roomRoleText(t.content, t);
  const visibleRanges = content.length > radius * 2
    ? [[0, radius], [content.length - radius, content.length]] as const : undefined;
  const text = visibleRanges?.map(([start, end]) => content.slice(start, end)).join("［中段省略］") ?? content;
  return { content, visibleRanges, excerpt: {
    sequence: t.seq, speaker: sourceName(t), kind: t.kind, ...(t.publicationKind && { status: t.publicationKind }), addressedTo: recipientNames(t), channel: t.channel ?? "scene",
    present: t.witnesses.flatMap(id => speakerName(t, id) ?? []), witnessCount: t.witnesses.length,
    createdAt: t.createdAt, storyTime: scene?.storyTime || undefined, location: scene?.location || undefined,
    ...(t.historicalAgreement && { validity: "历史约定，当前有效性待核实" }), text,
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
  channel?: MessageChannel;
  quotedText?: string;
  historicalAgreement?: boolean;
  interrupted?: boolean;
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

export function isRoomSummaryHiddenByWitness(seat: Pick<RoomSeat, "summary" | "summaryWitnessIds" | "summaryEpoch">, turn: Pick<RoomTurn, "witnesses" | "audienceSnapshot">): boolean {
  // 听众增多，原摘要可能越权。听众减少，原摘要可能跳过当时只属于留下这几个人的对话。
  // 两种情况都不能继承游标或把旧摘要拼进新一批原件。成员顺序不影响覆盖范围。
  const witnesses = seat.summaryWitnessIds ?? [];
  return !!seat.summary && ((seat.summaryEpoch ?? 0) !== (turn.audienceSnapshot?.audienceEpoch ?? 0) ||
    !sharedWith(witnesses, turn.witnesses) || !sharedWith(turn.witnesses, witnesses));
}

/** 先核实见证与版本。已提交正文只依赖发言快照，本棒变化只进入来源标记和尾部。 */
export function projectRoomHistory(input: RoomActorInput, limit: number): RoomHistoryProjection {
  const { seat, turn } = input;
  const target = replyTarget(input);
  // 缺少见证记录的旧摘要也不可见，允许回填当前听众共同见证的原文。
  const cutoff = deliverableRoomSummary(input)?.through ?? 0;
  const visible = witnessedHistory(input).filter(t => t.seq > cutoff);
  const recent = visible.slice(Math.max(0, visible.length - Math.max(0, limit)));
  const latest = recent.at(-1);
  // 最新玩家请求的归属独立于导演选中的目标，改接早先发言时也不移动协议断点。
  const current = !turn.advance && latest?.kind === "user" && (latest.seq === turn.seq - 1 || latest.turnId === input.activePlayerTurnId)
    ? latest : undefined;
  const committed: ModelMessage[] = [];
  let currentRequest: ModelMessage | undefined;
  for (const t of recent) {
    const own = t.speakerRoleId === seat.roleId;
    const message: ModelMessage = {
      role: own ? "assistant" : "user",
      content: (own ? "" : "[第" + t.seq + "棒] [" + historyLabel(t) + "] ") +
        (t.publicationKind ? "【中断，仅已发表片段】" : "") +
        (t.historicalAgreement ? "【历史约定，当前有效性待核实】" : "") + roomRoleText(t.content, t),
      source: { roomTurnId: t.turnId, sentAt: t.createdAt, messageChannel: t.channel ?? "scene", ...(t === target && { replyTarget: true }),
        ...(t === current && { currentUserRequest: true }) },
    };
    if (t === current) currentRequest = message;
    else committed.push(message);
  }
  if (!currentRequest) {
    const actor = speakerName(turn, seat.roleId) ?? seat.name;
    const audience = recipientNames(turn).join("、") || (turn.channel === "phone" ? "群里的人" : "在场众人");
    const action = turn.advance?.kind === "opening" && !recent.length ? "开场" : turn.advance ? "接着往下演" : "回应";
    currentRequest = { role: "user", content: "【群聊调度】轮到" + actor + "对" + audience +
        (turn.channel === "phone" ? "发群消息" : action) + "。",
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
    ...(target.historicalAgreement && { historicalAgreement: true }), ...(target.publicationKind && { interrupted: true }),
    recipients: recipientNames(target), inVisibleHistory, ...(target.channel === "phone" && { channel: "phone" }),
    ...(!inVisibleHistory && { quotedText: boundedQuote(target) }),
  } };
}

export function roomReplyHint(anchor: RoomReplyAnchor | undefined): string {
  if (!anchor) return "";
  const audience = anchor.recipients.length ? " 对 " + anchor.recipients.join("、") : "";
  const quote = (anchor.historicalAgreement ? "历史约定，当前有效性待核实。" : "") +
    (anchor.interrupted ? "中断，仅参考已发表片段。" : "") +
    (anchor.quotedText === undefined ? "" : "本席当时听到的原话：" + JSON.stringify(anchor.quotedText) + "。");
  return "接续第" + anchor.sequence + "棒 [" + anchor.speaker + audience + "]" + (anchor.channel === "phone" ? "的群消息" : "") + "。" + quote +
    "结合其后的变化，把话说给本棒受话人。";
}

export async function enrichRoomActor(input: RoomActorInput, access: ConversationContext["roleAccess"],
    verifier: Pick<StageProgressionVerifier, "reviewSeatEvidence">) {
  const { seat, turn } = input;
  input.checkDisclosure?.();
  const history = witnessedHistory(input);
  const actor = speakerName(turn, seat.roleId) ?? seat.name;
  const role = access.withStore(seat.roleId, s => s.business.getRole(seat.roleId));
  const set = readStageCardSetFromPayload(role.definition.payload);
  const stage = set && resolveActiveStage(set, { currentStageId: seat.stageId ?? null });
  if (stage?.transitions.length && !seat.stageLocked && set) {
    const current = history.filter(t => t.status === "completed" && t.seq > (seat.enteredAfter ?? 0)).slice(-ROOM_STAGE_HISTORY_LIMIT);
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
            sender: t.kind === "user" ? "user" : "assistant", channel: t.channel ?? "scene", round_key: t.replyToTurnId ?? t.turnId,
            ...(visibleRanges && { visibleRanges }) });
        }
        return { ...meta, content: text, ...(contextOnly && { contextOnly }) };
      });
      const entered = seat.enteredAfter;
      const stageId = seat.stageId;
      const freshAfterSequence = recent[0]!.seq - 1;
      if (messages.some(m => m.sequence > freshAfterSequence)) {
        const content = JSON.stringify({ actor, currentStage: stage.title, rules, freshAfterSequence, evidence });
        input.checkDisclosure?.();
        const verdict = await verifier.reviewSeatEvidence(seat.roleId, content, {
          roleName: actor, rules, alternatives, messages, anchorSequence: recent.at(-1)!.seq,
          stageEnteredAfterSequence: entered ?? 0, freshAfterSequence, receipts: [],
          permitsEvidence: (rule, item, span) => permitsSeatEvidence(rule, bySequence.get(item.sequence)!, seat.roleId, span),
        }, input.signal, input.checkDisclosure).catch(() => null);
        input.signal.throwIfAborted();
        input.checkDisclosure?.();
        const rule = verdict?.approved && rules.find(r => r.ruleId === verdict.ruleId);
        if (rule && !seat.stageLocked && seat.stageId === stageId && seat.enteredAfter === entered &&
            access.withStore(seat.roleId, s => s.business.getRole(seat.roleId).definitionRevision) === role.definitionRevision) {
          seat.stageId = rule.toStageId;
          seat.enteredAfter = turn.seq - 1;
        }
      }
    }
  }
  // 先核对最近的同组进度。没有可沿用的摘要时才从共同历史起点重算。
  resumeSummary(seat, turn, history);
}

/** 仅供空闲预热调用。缩批只在本地上下文容量预检失败时发生，不跳过长原件的中间部分。 */
export async function warmRoomSummary(actor: string, previous: string, candidate: readonly RoomTurn[],
    model: (system:string,content:string) => Promise<string>) {
    const summarySystem = "更新 actor 亲历的简短摘要。结合 previous 与按时间排列的 turns，保留仍有用的旧约定及准确称呼、数字、例外。写清谁对谁说过什么，谁提出异议、改了主意或兑现了承诺，因为什么。记下有后续的物件最后由谁放在哪里、本人和同伴各自的打算与未决问题。区分群消息、转述与现场亲见，约好不等于到场。分开后写清谁跟谁在一起，别把两人的经历写成大家共同目睹。勿猜测他人心意。不必逐条复述。";
  for (const max of [12000,5000,2400]) {
    const turns: Array<ReturnType<typeof describeTurn>["excerpt"]> = [];
    let chars = 0;
    for (const t of candidate) {
      const excerpt = describeTurn(t,Number.MAX_SAFE_INTEGER).excerpt;
      const cost = JSON.stringify(excerpt).length + 2;
      if (turns.length && chars+cost > max) break;
      turns.push(excerpt);
      chars += cost;
    }
    if (!turns.length) return;
    try {
      const text = await model(summarySystem,JSON.stringify({ actor,previous,turns }));
      if (text.trim()) return { text,count:turns.length };
      return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ROOM_MODEL_CONTEXT_EXCEEDED") || turns.length === 1) throw error;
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
  const channel = turn.channel ?? "scene";
  const phone = channel === "phone";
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
    input.checkDisclosure?.();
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
    const clock = phone ? undefined : turn.before?.ledger?.timeAndScene;
    const listeners: ExperienceAudience = { actorId: roleId, scope: {kind: "room", roomId, revision: turn.revision, channel},
      ...(clock?.clockMode === "story" && {storyTime: clock.storyTime}),
      presentIds: turn.audienceSnapshot?.playerWitnessed === false ? turn.witnesses : [...turn.witnesses, "player"], recipientIds: turn.addressedTo ?? [] };
    const target = replyTarget(input);
    const projection = projectRoomHistory(input, ROOM_STAGE_HISTORY_LIMIT);
    const recipients = recipientNames(turn);
    const audience = recipients.join("、") || (phone ? "群里的人" : "在场众人");
    const actor = speakerName(turn, roleId) ?? seat.name;
    const others = turn.witnesses.filter(id => id !== roleId).flatMap(id => speakerName(turn, id) ?? []);
    // 新一幕的第二、三位发言人也从头比较动作。前一次见面的坐姿不能算作刚在此处落座。
    // 取舍时回看的本人答复另行筛选，过去答应过的事仍可用来判断。
    const recentReplies = history.filter(t => !t.historicalAgreement && t.speakerRoleId === roleId && (t.channel ?? "scene") === channel &&
      (phone || t.before?.boundary?.generation === turn.before?.boundary?.generation))
      .slice(-4).map(t => roomRoleText(t.content, t));
    // 只考虑自己在场、尚未回应的玩家发言。其他席位转述的要求不当成对自己说的话。
    const exchange = input.activePlayerTurnId &&
      history.slice().reverse().find(t => t.kind === "user" || t.speakerRoleId === roleId);
    const roomPlayerLine = exchange && exchange.kind === "user" && exchange.turnId === input.activePlayerTurnId
      ? playerLineForActor(exchange.content, exchange.before?.cast ?? [], roleId) : undefined;
    // 直接接续同伴的提问时也可回看自己的取舍。不把对方的话记成玩家指令或目标回执。
    const peerLine = target?.kind === "role" && target.speakerRoleId && target.speakerRoleId !== roleId &&
      target.addressedTo?.includes(roleId) && turn.addressedTo?.includes(target.speakerRoleId)
      ? playerLineForActor(roomOwnSpeech(target), target.before?.cast ?? [], roleId) : "";
    const decisionReplies = history.filter(t => t.status === "completed" && !t.historicalAgreement && t.speakerRoleId === roleId && (t.channel ?? "scene") === channel &&
      (!t.addressedTo?.length || t.addressedTo.some(id => turn.addressedTo?.includes(id))))
      .slice(-4).map(roomOwnSpeech).filter(Boolean);
    const repetition = repeatedBehavior(history);
    const beat = roomStoryBeat(turn, history, { roleId, activePlayerTurnId: input.activePlayerTurnId });
    // 投影里的近史仍可能被请求预算裁掉。让预算器先保留问到的原话和直接答复，只给没能装入的原件补引文。
    const earlier = input.pendingTask ? [] : roomRecallEvidence(
      target ?? history.at(-1), turn.seq, input.readEarlier, { excludedId: turn.replyToTurnId ?? null, recent: history });
    const laterScene = beat.sceneEntry && !!exchange && exchange.channel !== "phone" && !!roomPlayerLine && (exchange.boundary?.sourceTurnId === exchange.turnId ||
      startsLaterScene([{ content: roomPlayerLine }]));
    // 定向接续可能隔了数棒，召回与世界书同时使用原话和近况。
    const queryTurns = history.slice(-3).filter(t => t !== target);
    if (target) queryTurns.unshift(target);
    const query = queryTurns.map(t => historyLabel(t) + "：" + t.content).join("\n");
    const placeText = clock?.location && (!beat.sceneEntry || beat.declaredPlace)
      ? [clock.location, clock.subLocation].filter(Boolean).join("·") : "";
    const present = input.privateStoryTime !== undefined ? { ...listeners, storyTime: input.privateStoryTime } : listeners;
    const peerCast = turn.witnesses.flatMap(id => {
      const name = speakerName(turn,id);
      return name ? [{ roleId:id, name }] : [];
    });
    let currentPeers: (() => boolean) | undefined;
    const peers = !input.pendingTask && peerContext(db,roleId,present,now(),{
      cast:peerCast, ...(input.canUsePlan && { canUsePlan: input.canUsePlan }), retainProof: check => { currentPeers = check; },
    });
    // 只向本人展示亲历的候选。委托、工具续行使用原来的公开上下文，不借用私人提示。
    const privateMemory = !role.isBuiltin && turn.revision === 1 && !input.pendingTask && input.considerPrivate && input.privateAudienceCurrent?.() ? await considerPrivateMemory(db, roleId, {
      actor, role, stageId: seat.stageId ?? null, turnId: turn.turnId, channel, signal, now: now(),
      audience: present,
      public: {
        listeners: ["玩家", ...others], to: audience, premise: input.premise ?? "", place: placeText,
        recent: queryTurns.map(t => describeTurn(t, 160).excerpt),
      },
      query: [placeText, (target ?? history.at(-1))?.content, roomPlayerLine].filter(Boolean).join("\n"),
      lookup: ctx.memory.privateDialogueSources.bind(ctx.memory), consider: input.considerPrivate,
    }) : undefined;
    check();
    const privateCue = privateMemory?.cue;
    // 先确认取舍再构造工具。带私人提示的轮次不连接外部工具，也不把检索词发送给向量服务。
    catalog = await loadAgentTools({
      roleId, taskId, audience: listeners, localRoomOnly: !!privateCue || !!input.constraints?.includes("no_public_explanation"), continuationResourceIds,
      appStore: ctx.appStore, roleAccess: ctx.roleAccess, memory: ctx.memory,
      appRoot: ctx.appRoot, workspaceDir: storage.paths.workspaceDir, admin: ctx.adminServices,
      ...(ctx.outbound ? { outbound: ctx.outbound } : {}),
    });
    check();
    const { warnings, skillBriefs } = catalog;
    const tools = catalog.tools.filter(tool => tool.name !== "state_update");
    const behavior = new BehaviorContextFactory(db, roleId, listeners,
      { mode: "room", channel, query: peerLine || roomPlayerLine || "", privateStoryTime: input.privateStoryTime });
    const recall = await ctx.prompt.autoRecall(roleId, executionId, [], [], query, clock?.clockMode === "story", input.signal, ctx.now(), listeners);
    check();
    const clues = history.slice(-6);
    if (target && !clues.includes(target)) clues.unshift(target);
    // 旧书保留原有近况检索。带轮次策略的条目只从本棒原话和明确接续的目标重新激活；当棒与目标词优先于历史背景。
    const sources: WorldbookSource[] = clues.map(t => {
      const historical = t !== history.at(-1) && t !== target;
      return { text: t.content, historical, priority: historical ? 10 : 40 };
    });
    // 起点只在开场或本席初次登场时触发。常驻背景不会每棒重置关键词的冷却。
    const firstAppearance = !!(input.premise || input.sharedWorldbook) &&
      !history.some(t => t.speakerRoleId === roleId) && !input.hasEarlierSpeech?.();
    if (input.premise && firstAppearance)
      sources.push({ text: input.premise, historical: false, priority: 20 });
    if (input.sharedWorldbook && firstAppearance && turn.before?.cast?.length)
      sources.push({ text: turn.before.cast.map(s => s.name).join("、"), contextOnly: true, priority: 4 });
    if (placeText) sources.push({ text: placeText, contextOnly: true, priority: 5 });
    const booksForTurn = roomTurnWorldbook(db, {
      access: ctx.roleAccess, roleId, roomId, turnId: turn.turnId, turnSeq: turn.seq, executionId, channel, stageId: seat.stageId ?? null,
      sharedWorldbook: input.sharedWorldbook ?? null, sharedPlace: input.sharedPlace, sources,
    });
    if (booksForTurn.lookupTool) tools.push(booksForTurn.lookupTool);
    const preset = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getVersionConfig(null));
    // 私聊中形成的自由文本状态不能随换场进入公开发言模型。
    const roleState = { outfitId: seat.outfitId ?? null };
    const outfits = phone ? [] : new AppearanceStore(db, roleId).listOutfits();
    const outfit = outfits.find(o => o.outfitId === seat.outfitId);
    const sprites = outfit?.sprites ?? [];
    const directives: RoomDirective[] = [];
    const bindings: Record<string, SpritePerformance> = {};
    for (const item of outfits) for (const sprite of item.sprites)
      if (sprite.performance) bindings[sprite.assetId] = sprite.performance;
    let holdOutput = false;
    const patches: SceneLedgerPatch[] = [];
    const locationTracking = !phone && preset.enabledBuiltinGroups.has("time_and_scene");
    const cast = turn.before?.cast ?? [seat];
    let scene = actorScene(phone ? undefined : turn.before?.ledger, seat, cast, { boundary: turn.before?.boundary });
    const place = !phone && turn.before?.background;
    const proposals = roomProposalView(scene.goals, roleId, history,
      !phone && preset.enabledBuiltinGroups.has("goals") ? input.readProposals : undefined, input.constraints, input.canUsePlan);
    const story = [
      roomStoryDirection(beat),
      !phone && input.environment ? "【本区公共环境】当前场记优先，未确认的细节不作推断。" + JSON.stringify(input.environment) : "",
      judgementInstruction(input.constraints ?? []),
      phone && preset.enabledBuiltinGroups.has("present_and_spatial") ? roomPhoneSceneHint(turn, history) : "",
      !phone && preset.enabledBuiltinGroups.has("goals") && proposals.responses.length
        ? "【本人提议的后续回应】按实际答复和此后的动作接续，不重复询问。只说了打算的事仍未做完。\n" + JSON.stringify(proposals.responses)
        : "",
    ].filter(Boolean).join("\n");
    // 提示中的后续回应不覆盖私有目标。只有本席交付的新补丁可以写回，经撤回或重演后重新核对。
    const promptScene = namedRoomScene({ ...scene, goals: proposals.goals }, cast);
    const { returningFromPhone, appeared } = beat;
    const unplaced = appeared && turn.witnesses.some(id => id !== roleId && !appeared.includes(id));
    const companions = others.join("、");
    const playerTime = !phone && exchange && exchange.channel !== "phone"
      ? statedRoomTime(exchange.content) ?? statedRoomTime(afterRoomVocative(exchange.content, exchange.before?.cast ?? []) ?? "")
      : undefined;
    const progress = turn.advance && !input.pendingTask
      ? roomStoryProgress(roomId, history, turn.before?.boundary?.generation ?? 0) : undefined;
    // 触发工具、前台等待和重试之间，原件可能被编辑、撤回或删除。
    const checkSources = () => {
      check();
      if (currentPeers && (input.privateAudienceCurrent?.() === false || !currentPeers()))
        throw new AppError(409, "ROOM_MEMORY_CHANGED", "本次接话参考的同伴经历已变化，请重试");
      if (privateCue && (!input.privateAudienceCurrent?.() || !privateMemory.current()))
        throw new AppError(409, "ROOM_MEMORY_CHANGED", "本次接话参考的单聊经历已变化，请重试");
      if (!booksForTurn.access.isCurrent())
        throw new AppError(409, "ROOM_WORLDBOOK_CHANGED", "本次接话使用的世界书已变化，请重试");
    };
    // 现场句段可能早于模型终态送达。只有同伴记忆时也须在每次发表前核对原件。
    const publication = {
      publish(unit: RoomPublishedSegment) {
        checkSources();
        input.checkDisclosure?.(unit.sourceText);
        return input.publication.publish(unit);
      },
    };
    // 引用了单聊原件时，标签不能绕过正文，把未说出口的地点、区域或自由语气写进公开句段。
    // 地点只在关联句段真正发表时核对。未消费的候选留在本次执行内，不随结果存盘。
    const constrained = !!privateCue || input.constraints?.includes("no_public_explanation");
    const unverified = constrained ? new WeakMap<RoomDirective, NonNullable<RoomDirective["place"]>>() : null;
    const stream = new RoomSegmentStream(roomId, turn, directives, bindings, text => roomRoleText(text, turn), publication,
      unverified ? (directive, visible) => {
        const candidate = unverified.get(directive);
        const stated = (value: string) => visible.includes(value) || roomPlayerLine?.includes(value);
        if (!candidate || !stated(candidate.location)) return;
        directive.place = stated(candidate.subLocation) ? candidate : { ...candidate, subLocation: "" };
        directive.background = booksForTurn.resolveBackground(directive.place);
      } : undefined);
    const buildPrompt = (_messages: readonly ModelMessage[], round: number) => {
      holdOutput = lifecycle.holdsOutput(taskId);
      const taskBrief = ctx.prompt.buildTaskBrief(storage, roleId, taskId, executionId);
      const summary = deliverableRoomSummary(input)?.summary;
      const prompt = ctx.prompt.buildSystemPrompt({
        ...userProfile,
        roleContext: { ...role, state: roleState }, ...behavior.create(recall, now(), round),
        ...(peers && { peerContext: peers }),
        recallWarning: recall.warning, skillBriefs, warnings, tools,
        pendingMessages: [], taskBrief, continuation: input.pendingTask && taskBrief ? taskBrief : null,
        autonomy: null, segmentHalt: null, dialogueMode: phone || scene.timeAndScene.clockMode === "realtime" ? "chat" : "story", replyChannel: channel,
        groupChat: true, recentReplies, decisionReplies, returningFromPhone,
        ...(playerTime && { playerTime }),
        ...(progress && { storyContinue: true, storyProgress: progress }),
        room: {
          cast: [
            "房间：" + name + "。本棒发言人：" + actor + "。本棒受话人：" + audience + "。",
            place && !beat.sceneEntry && !scene.timeAndScene.location ? "可见背景：" + [place.location, place.subLocation].filter(Boolean).join("·") + "。" : "",
            beat.sceneEntry ? "这是本次见面的起点。从现在的话和动作接戏，旧站位和约定不能证明同伴此刻做了什么。" : "",
            others.length ? (unplaced ? "这段公开对话的听众还有" + companions + "。同行和视线按本幕经过判断，不必逐个报到，不替同伴安排站位和行动。" :
              "另有" + companions + (phone ? "能读到这条群消息。" : "在场。")) +
              "即便只对玩家说话，也按设定中有人在场时的分寸，独处限定的称呼和举止不要带到人前。" : "",
          ],
          declaredPlace: beat.declaredPlace,
          ...(story && { story }),
          ...(input.premise && { premise: input.premise }),
          ...(privateCue && { privateCue }),
          replyHint: roomReplyHint(projection.anchor),
          stageChanged: seat.enteredAfter === turn.seq - 1,
          ...(peerLine && { peerLine }),
          recentPeerReplies: recentPeerReplies(turn, history),
          ...(input.continuity && {continuity:input.continuity}),
          ...(repetition && { behavior: repetition.function }),
          ...(earlier.length && { earlier }),
          ...(projection.ownAddresses && { ownAddresses: projection.ownAddresses }),
          ...(projection.anchor?.quotedText && { quotedTurnId: projection.anchor.turnId }),
          ...((turn.beatIntent || turn.beatFunction) && { suggestion:
            [turn.beatFunction && beatLabels[turn.beatFunction],turn.beatIntent].filter(Boolean).join("，") }),
          ...(summary && { summary }),
        },
        ...(roomPlayerLine ? { roomPlayerLine, laterScene } : {}),
        sceneLedger: { enabled: preset.hasAnySceneFeatureForGuardrails, state: promptScene },
        dialoguePreset: preset, activeStageId: seat.stageId ?? null, outfitBrief: phone ? null : ctx.prompt.buildOutfitBrief(storage, roleId, roleState),
        inlinePerformance: phone ? null : { sprites, voiceEmotion: !constrained },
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
      inlineSceneTags: { onPatches: items => { if (!phone && preset.hasAnyWritableSceneOutput) patches.push(...items); } },
      systemPrompt: buildPrompt, inlinePerformanceTags: {
        ...performanceCatalog(sprites, outfits), scenePlaces: locationTracking, initialOutfitId: seat.outfitId ?? null,
        onDirectives: (items, offset) => {
          if (phone) return;
          for (const item of items) {
            const directive: RoomDirective = { ...item, offset: item.offset + offset };
            if (item.outfit) directive.homeAssetId = outfits.find(o => o.outfitId === item.outfit)?.home?.assetId ?? "";
            if (unverified) {
              delete directive.voice;
              delete directive.place;
              if (item.place) unverified.set(directive, item.place);
            } else if (item.place) directive.background = booksForTurn.resolveBackground(item.place);
            directives.push(directive);
          }
        } },
      toolForegroundWaitMs: ctx.toolForegroundWaitMs, onToolBackgrounded: () => {
        db.prepare("UPDATE executions SET status='paused',updated_at=? WHERE execution_id=? AND status='running'").run(now(),executionId);
        input.releaseSlot();
      },
      onBackgroundToolSettled:settlement=>ctx.runner.handleBackgroundToolSettled({...settlement,windowId:null}),
      registerBackgroundTool: promise => { background = promise; },
      signal, checkRunning: checkSources, checkDispatch: checkSources, checkStopBoundary: check, now: ctx.now,
      emitDelta: chunk => { if (!phone && !holdOutput) stream.append(chunk); },
      onTrailingControlBlock: () => { if (!phone && !holdOutput) stream.settleBeforeControlBlock(); },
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
        checkSources();
        db.prepare("UPDATE executions SET status='running',updated_at=? WHERE execution_id=? AND status='paused'").run(now(),executionId);
        resume = true;
      }
    }
    await stream.drain();
    checkSources();
    const resolution = lifecycle.resolve(result, !!input.pendingTask && !input.playerReply);
    const decision = resolution?.decision ?? null;
    let text = resolution?.notice ?? roomRoleText(result.text, turn);
    if (phone) text = phoneSpeech(text);
    const deferred = decision?.action.kind === "continue" ||
      (decision?.action.kind === "pause" && decision.action.waitReason === engineeringWait);
    if (!text.trim()) throw Error("ROOM_EMPTY_REPLY");
    const final = deferred || phone ? undefined : stream.finish(text, !!resolution?.notice);
    if (final) text = final.text;
    checkSources();
    input.checkDisclosure?.(text);
    if (resolution?.notice || phone) {
      directives.length = 0;
    } else {
      const prefixLength = result.text.length - roomRoleText(result.text, turn).length;
      if (prefixLength) {
        for (const directive of directives) directive.offset = Math.max(0, directive.offset - prefixLength);
      }
      // 只有后面确实跟着可见句段的地点才会切换背景。先合并该棒所有增量，防止晚到的地点抹掉新站位。
      const endOffset = text.trimEnd().length;
      const arrival = directives.slice().reverse().find(item => item.background && item.offset < endOffset)?.background;
      const publicPatches = constrained
        ? patches.map(p => witnessedRoomPatch(p, [roomPlayerLine, text].filter(Boolean).join("\n"), cast))
        : patches;
      if (arrival) appendRoomArrival(publicPatches, arrival);
      if (beat.sceneEntry) scene = resumeRoomScene(scene, publicPatches);
      let goalEvidence: GoalEvidenceContext | undefined;
      if (preset.guardrailsEnabled && preset.guardrailRules.antiOmniscience &&
          preset.enabledBuiltinGroups.has("goals") && !input.pendingTask && !taskId) {
        // 只取本席刚听到的发言。对其他席说的话、导演安排和私聊均不能代替玩家应允。
        goalEvidence = {
          checkProgress: laterScene || asksAboutOutcome(roomPlayerLine ?? ""),
          lines: [
            ...(roomPlayerLine && exchange ? [{ source: "user" as const, sequence: exchange.seq, text: roomPlayerLine }] : []),
            ...history.slice(-12).filter(t => t.status === "completed" && t.speakerRoleId && t.speakerRoleId !== roleId &&
                t.seq > (exchange ? exchange.seq : turn.seq))
              .map(t => ({ source: "peer" as const, sequence: t.seq, text: roomRoleText(t.content, t) })),
            { source: "self", sequence: turn.seq, text },
          ],
        };
      }
      for (const { patch, goalTurn } of prepareScenePatchesForTurn(scene, publicPatches)) {
        scene = updateRoomLedger(scene, patch, seat, cast, { allowedBuiltinGroups: preset.enabledBuiltinGroups, goalTurn, ...(goalEvidence ? { goalEvidence } : {}) });
      }
    }
    // 只快照本棒用到的绑定，后台工具恢复或重启补交时仍使用同一份演出。
    const usedSprites = new Set(directives.map(d => d.sprite));
    if (seat.assetId) usedSprites.add(seat.assetId);
    const spritePerformances: Record<string, SpritePerformance> = {};
    for (const [assetId, performance] of Object.entries(bindings))
      if (usedSprites.has(assetId)) spritePerformances[assetId] = performance;
    if (!phone && directives.some(item => item.outfit)) seat.outfitLocked = true;
    const associationUsed = !!input.sharedPlace?.association || booksForTurn.automatic.some(m =>
      !!m.association && booksForTurn.access.deliveredKeys.has(worldbookEntryKey(m)));
    const reply: RoomActorResult = { channel, text, directives, seat, spritePerformances,
      ...(!phone && { ledger: publicRoomLedger(scene) }),
      ...(associationUsed && { associationUsed: true }),
      ...(final && { tail: final.tail }) };
    if (deferred && decision) {
      reply.pendingTask = { taskId: decision.taskId, executionId, roleId, roomId, turnId: turn.turnId, revision: turn.revision };
    }
    checkSources();
    const finished = db.transaction(() => {
      // 仅本人执行记录保存回看过的证据编号。公开回复、房间历史与断点恢复都不带该字段。
      const saved = privateMemory && !deferred && privateMemory.current()
        ? { ...reply, privateMemory: privateMemory.receipt } : reply;
      if (!db.prepare(`UPDATE executions SET status='completed',updated_at=?,room_result_json=?,task_decision_json=?
          WHERE execution_id=? AND status='running'`)
          .run(now(), JSON.stringify(saved), decision ? JSON.stringify(decision) : null, executionId).changes) {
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
