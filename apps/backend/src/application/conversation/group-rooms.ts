import type { MobileActorMeter } from "./room-model.js";
import { MobileRoomRun, roomPrice, runChanged, turnToken, type RoomPrice } from "./mobile-room-run.js";
import { audienceSeats, currentAudienceView, departedZone, freezeAudience, historicalAudience, inFocus,
  initialSpace, moveMembers, type ExpectedAudience, type RoomMove } from "../../domain/room-audience.js";
import { disclosureProof, projectRoomContext, publicTurn } from "./room-context-projector.js";
import { observationHash, projectPublishedObservation, roomSourceHash, validPublicationUnit } from "../../domain/room-observation.js";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from "node:events";
import type { RoomHistorySearch } from "../../domain/history-search.js";
import { AppError } from "../../domain/errors.js";
import { storeRoomScene, type RoomSceneGenerator } from "../media/room-scenes.js";
import type { SceneImageConfigSnapshot, SceneImageLayerMode } from "../../domain/scene-image.js";
import { resolveSpritePerformance } from "../../domain/appearance.js";
import { ROOM_SPEECH_MARKER, segmentMessage } from "../../domain/message-segments.js";
import { publicRoomSceneText, statedRoomArrival, statedRoomElapsed } from "../../domain/player-input.js";
import { segmentDirectives } from "../../domain/segment-performance.js";
import { assertPublishedEnd } from "../../domain/execution-output.js";
import { roomSegment } from "./room-publication.js";
import {
  ROOM_STAGE_HISTORY_LIMIT, warmRoomSummary, deliverableRoomSummary,
  type RoomActorInput,
  type RoomActorResult,
} from "./room-actor.js";
import { afterRoomVocative, playerAddress } from "./room-address.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { ROOM_INTERACTION_WINDOW } from "../../domain/room-interaction.js";
import { buildReplyWindow, discloseReplyWindow, latestShared, type PublicReplyWindow, localDecision, rankSpeakers, type SpeakerCandidate } from "../../domain/room-speaker.js";
import { directPeerRequest, roomInteractionSignals } from "./room-interactions.js";
import type { DirectorPublicSeat, RoomPublicPosition } from "../../domain/room-turn.js";
import { directorSeats, publicPosition } from "./room-director-context.js";
import { fastDecision, speakerEligibility, newExchange, spendBeat, refundBeat, returnSpeaker } from "./room-speaker-funnel.js";
import { startsLaterScene } from "./dialogue-continuity.js";
import { createEmptyWindowSceneState } from "../../domain/scene-ledger.js";
import { publicRoomLedger, preparePublicRoomScene, reentryLedger, withoutDepartedRoomSeats } from "./room-ledger.js";
import { departedAfter, departureEpochs, leaveScene, reconcileCarry, returnToScene,
  validateRestoredScene, visibleCarry } from "./room-reentry.js";
import type { RoomTaskAnchor } from "./task-lifecycle.js";
import type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";
import { invalidateMobileRoom } from "../../storage/conversation/mobile-room-interactions.js";
import { publishMobileTurn } from "./mobile-room-cognition.js";
import type { MobileRoomScope } from "../../domain/room-turn.js";
import { mobileActorInput, mobileRoomPlan, validateMobileCommand,
  type MobileRoomActorInput, type MobileRoomCommand, type MobileRoomCallbacks } from "./mobile-room-engine.js";
import { mobileRoomVisible, sameMobileRoom, validMobileRoomScope } from "./room-mobile-scope.js";

export type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";
export type { MobileRoomScope, MobileRoomCommand, MobileRoomCallbacks };

import type { RoomState as State, DirectorDecision, DirectorBinding, RoomImageAnchor, RoomIndex, RoomPresentationProgress, RoomPublishedSegment } from "../../domain/room-turn.js";
export type { DirectorDecision, DirectorBinding, RoomIndex } from "../../domain/room-turn.js";
import { RoomDirectory, RoomStore } from "../../storage/conversation/room-store.js";
import { markRoomMessages, roomMessageRead, roomPhoneRows } from "../../storage/conversation/mobile-room-data.js";
import type { StageEvidencePolicy } from "../../domain/stage-evidence-scope.js";
import type { RoomStageEvidenceService } from "./room-stage-evidence-service.js";
import type { MessageChannel } from "../../domain/conversation-records.js";
import type { RoomWorldbookOption, RoomWorldbookRef } from "../../domain/room-worldbook.js";
import { roomStoryBeat, type RoomStoryBeat } from "./room-story.js";
import { roomEnvironment, type RoomEnvironmentSources } from "./room-environment.js";
import { publicEnvironment } from "../../domain/room-environment-anchor.js";
import { continuityContext, summaryReadiness } from "./room-continuity.js";
import { roomRecollections } from "./room-recollections.js";

interface RoomSetup {
  dialogueMode?: "chat" | "story" | undefined;
  avatar?: Buffer | undefined;
  channel?: MessageChannel | undefined;
  premise?: string | undefined;
  sharedWorldbook?: RoomWorldbookRef | null | undefined;
}

interface RoomDeps extends RoomEnvironmentSources {
  stageEvidence?: RoomStageEvidenceService;
  now(): Date;
  index: Database.Database;
  root: string;
  scenes: RoomSceneGenerator;
  seat(id: string): RoomSeat;
  dailyAppearance?(id: string): { outfitId: string; assetId: string | null; homeAssetId: string | null } | undefined;
  available(id: string): boolean;
  canSpeak(id: string): boolean;
  observeActivity?(listener: (roleId: string) => void): () => void;
  exists(id: string): boolean;
  busy(id: string, foreground?: boolean): boolean;
  prepareForeground?(id: string): Promise<void> | void;
  idle(id: string): void;
  summarize?(id: string, system: string, content: string, signal: AbortSignal, check: () => void): Promise<string>;
  enrich(input: RoomActorInput): Promise<void>;
  actor(input: RoomActorInput): Promise<RoomActorResult>;
  mobilePrice?(roleId: string): RoomPrice | undefined;
  mobileActor(input: MobileRoomActorInput, beforeDispatch: () => void, meter: MobileActorMeter): Promise<string>;
  recovered(turn: RoomTurn, roomId: string): RoomActorResult | null;
  taskReady(anchor: RoomTaskAnchor): "ready" | "waiting" | "closed";
  taskInvalidated(anchor: RoomTaskAnchor): void;
  validateDirector(binding: DirectorBinding): void;
  worldbooks(ids: readonly string[]): RoomWorldbookOption[];
  resolveWorldbook(ids: readonly string[], ref: RoomWorldbookRef): RoomWorldbookOption | null;
  worldbookCurrent(ref: RoomWorldbookRef): boolean;
  authorPosition?(id: string): RoomPublicPosition;
  direct(binding: DirectorBinding | null, candidates: SpeakerCandidate[], present: DirectorPublicSeat[], window: PublicReplyWindow, remaining: number, signal: AbortSignal, story: RoomStoryBeat, beforeDispatch: () => void): Promise<DirectorDecision | null>;
  remember(roleId: string, room: RoomIndex, turn: RoomTurn): void;
  invalidateMirror?(roleId: string, roomId: string, seq: number, revision: number): void;
}
const conflict = (message: string) => new AppError(409, "ROOM_STATE_CHANGED", message);
const anchor = (turn: RoomTurn) => turn.turnId + "/" + turn.revision;
function participates(state: State, seat: RoomSeat, channel: MessageChannel = state.channel ?? "scene") {
  const only = state.channelOnly?.[seat.roleId];
  return seat.present && (!only || only === channel);
}

function nextChannel(state: State) {
  return state.pendingChannel ?? state.channel ?? "scene";
}

function sceneBefore(room: RoomStore, state: State, turn: RoomTurn): RoomSceneState {
  const present = turn.mobileWitnesses ?? turn.witnesses;
  const before: RoomSceneState = {
    background: null, present,
    ...(turn.audienceSnapshot?.zoneId && { zoneId: turn.audienceSnapshot.zoneId,
      spatialRevision: turn.audienceSnapshot.spatialRevision ?? 0 }),
    cast: state.seats.filter(s => present.includes(s.roleId)).map(({ roleId, name }) => ({ roleId, name })),
    ...(state.boundary && { boundary: state.boundary }), ...(state.sceneScope && { sceneScope: state.sceneScope }),
  };
  // 群消息不携带现场快照。即使消息由全群见证，也不能据此向后来者转交上次见面的站位和持物。
  if (turn.channel === "phone") return before;
  const returning = new Map(present.filter(id => state.reentry?.[id]?.returnEpoch !== undefined)
    .map(id => [id,turn.departureEpochs?.[id] ?? 0]));
  const consume = (ledger?: State["ledger"]) =>
    visibleCarry(state,ledger,returning,new Date(turn.createdAt),id => room.find(id),turn.kind === "role");
  const snapshot = { background: state.background ?? null, ...(state.ledger && { ledger: state.ledger }) };
  if (state.sceneScope && !sharedWith(state.sceneScope.witnesses, present)) {
    turn.previousScene = snapshot;
    if (!state.sceneScope.paused && (state.spatialState?.revision ?? 0) === 0) {
      const visible = reentryLedger(state.ledger, present);
      if (visible) {
        before.ledger = visible;
      }
    }
    consume(before.ledger);
    return before;
  }
  consume();
  return { ...before, ...snapshot };
}

function restoreScene(state: State, turn: RoomTurn) {
  const { before } = turn;
  if (turn.channel !== "phone") {
    const previous = turn.previousScene ?? before;
    state.background = previous?.background ?? null;
    if (previous?.ledger) state.ledger = previous.ledger;
    else delete state.ledger;
  }
  if (before?.sceneScope) state.sceneScope = before.sceneScope;
  else delete state.sceneScope;
  if (before?.boundary) state.boundary = before.boundary;
  else delete state.boundary;
  if (state.spatialState) state.spatialState.generation = state.boundary?.generation ?? 0;
}

function resetRevision(state: State, turn: RoomTurn) {
  const member = state.seats.find(s => s.roleId === turn.speakerRoleId);
  if (turn.preSeat) {
    if (member) state.seats[state.seats.indexOf(member)] = { ...turn.preSeat, present: member.present };
    turn.seatSnapshot = { ...turn.preSeat };
    turn.assetId = turn.preSeat.assetId;
  }
  restoreScene(state, turn);
  validateRestoredScene(state, turn);
  if (turn.proposedAudience) {
    turn.addressedTo = turn.proposedAudience;
    delete turn.proposedAudience;
  }
  delete turn.disclosureProof;
  delete turn.explicitHandoff;
  delete turn.afterLedger;
  delete turn.environmentUsage;
  turn.scene = null;
  turn.content = "";
  turn.segments = [];
  turn.deliveryPending = false;
}
export class GroupRooms {
  private readonly stores = new Map<string, RoomStore>();
  private readonly permits = new Map<string, MobileRoomRun>();
  private mobileAuthority?: (scope: MobileRoomScope) => boolean;
  // 仅作调度提示。重启时由未完成发言与角色库内的原执行共同恢复。
  private readonly pendingTasks = new Map<string, RoomTaskAnchor>();
  private readonly events = new EventEmitter();
  private readonly running = new Map<string, {
    mobileMeter?: MobileActorMeter;
    roleId: string;
    controller: AbortController;
    suspended: boolean;
  }>();
  private readonly warming = new Map<string, NodeJS.Timeout>();
  private warmController?: AbortController;
  /** 一次只预热一个本人的摘要。空闲队列不占演员槽，前台可立即中断。 */
  private queueSummary(room:RoomStore, turn:RoomTurn) {
    if (!this.deps.summarize || this.closed || turn.mobile || turn.kind !== "role" || !turn.speakerRoleId ||
        turn.status !== "completed" || turn.seq < 48) return;
    const id = room.info.roomId, roleId = turn.speakerRoleId;
    clearTimeout(this.warming.get(id));
    this.warming.set(id,setTimeout(() => {
      this.warming.delete(id);
      const controller = new AbortController();
      const idle = () => !this.closed && !controller.signal.aborted && !this.running.size && !this.deciding.size &&
        !this.pendingTasks.size && ![...this.typing.values()].some(m => [...m.values()].some(until => until > Date.now())) &&
        this.deps.available(roleId) && this.deps.canSpeak(roleId) && !this.deps.busy(roleId);
      const work = async () => {
        if (this.warmController || !idle()) return;
        const current = () => {
          const state = room.read();
          return idle() && !state.mobile && !state.ready && !state.pending && !state.redo &&
            this.currentAudience(state,turn) && room.latest()?.status !== "generating";
        };
        if (!current()) return;
        const job = room.prepareSummary(roleId,turn.witnesses);
        if (!job || summaryReadiness(job.turns.length) !== "idle") return;
        this.warmController = controller;
        const check = () => {
          if (!current() || !room.summaryCurrent(job)) throw conflict("摘要预热已让位");
        };
        const batch = job.turns.map(t => publicTurn(t,turn.witnesses,job.previous.epoch));
        const outcome = await warmRoomSummary(turn.name,job.previous.summary,batch,
          (system,content) => this.deps.summarize!(roleId,system,content,controller.signal,check));
        if (outcome && current()) room.commitSummary(job,outcome.count,outcome.text);
      };
      const task = work().catch(() => {
        if (!controller.signal.aborted) console.warn("ROOM_SUMMARY_WARM_FAILED",id);
      }).finally(() => {
        if (this.warmController === controller) delete this.warmController;
        this.jobs.delete(task);
      });
      this.jobs.add(task);
    },250));
  }
  stopRole(roleId: string) {
    this.warmController?.abort();
    this.deps.stageEvidence?.stopRole(roleId);
    for (const job of this.running.values())
      if (job.roleId === roleId)
        job.controller.abort();
  }
  private readonly failures = new Map<string, number>();
  private readonly deciding = new Map<string, AbortController>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly images = new Map<string, {
    anchor: RoomImageAnchor;
    controller: AbortController;
    promise: Promise<void>;
  }>();
  private cancelImages(id: string, turnId: string, revision: number) {
    for (const job of this.images.values()) {
      const a = job.anchor;
      if (a.roomId === id && a.turnId === turnId && a.revision === revision) job.controller.abort();
    }
  }
  private mediaChanged(room: RoomStore, automaticAt?: string) {
    const state = room.read();
    if (automaticAt) state.lastAutomaticImageAt = automaticAt;
    state.mediaVersion = (state.mediaVersion ?? 0) + 1;
    room.save(state);
  }
  sceneOptions(id: string, turnId: string, revision: number) {
    const turn = this.get(id).latest();
    if (!turn || turn.channel === "phone" || turn.audienceSnapshot?.playerWitnessed === false || turn.turnId !== turnId || turn.revision !== revision)
      throw conflict("发言已更新");
    return this.deps.scenes.options(turn);
  }
  requestScene(id: string, turnId: string, revision: number, layer: SceneImageLayerMode) {
    // HTTP 只等到任务已持久受理，后续由房间流通知。失败可在原棒手动重试。
    void this.startImage(id, turnId, revision, layer).catch(() => {});
    return this.view(id);
  }
  async generateScene(id: string, turnId: string, revision: number, layer: SceneImageLayerMode) {
    await this.startImage(id, turnId, revision, layer);
    return this.view(id);
  }
  private startImage(id: string, turnId: string, revision: number, layer: SceneImageLayerMode,
    automatic?: SceneImageConfigSnapshot) {
    const room = this.get(id), turn = room.latest();
    if (this.closed || !turn || turn.channel === "phone" || turn.turnId !== turnId || turn.revision !== revision || turn.deleted || turn.status !== "completed")
      throw conflict("发言已更新");
    const initial = room.read();
    const capture = (source: RoomTurn, state: State, config?: SceneImageConfigSnapshot) =>
      this.deps.scenes.prepare(id, source, layer, roomEnvironment(room, state, source.witnesses, this.deps, source).anchor, config);
    const { anchor: target, generate } = capture(turn, initial, automatic);
    if (turn.scene?.layer === layer && turn.scene.inputHash === target.inputHash) return Promise.resolve();
    const key = JSON.stringify(target);
    const active = this.images.get(key);
    if (active) return active.promise;
    const jobId = randomUUID(), controller = new AbortController();
    const now = () => this.deps.now().toISOString();
    // 允许同一现场继续交棒。换幕、换区、公开环境或素材变化后，旧图不得回填。
    const sceneKey = (state: State) => roomSourceHash([state.boundary?.generation, state.spatialState?.focusZoneId,
      state.spatialState?.revision, state.ledger?.timeAndScene, state.ledger?.userLocked.windowRules,
      state.background, state.sharedWorldbook, state.seats.find(s => s.roleId === turn.speakerRoleId)?.outfitId]);
    const acceptedScene = sceneKey(initial);
    const currentSource = () => {
      const source = room.find(target.turnId), state = room.read();
      if (this.closed || controller.signal.aborted || !source || source.deleted || source.revision !== target.revision ||
          source.status !== "completed" || source.channel === "phone" || source.audienceSnapshot?.playerWitnessed === false ||
          sceneKey(state) !== acceptedScene || !source.speakerRoleId || !this.deps.exists(source.speakerRoleId)) return;
      try {
        if (capture(source, state).anchor.inputHash === target.inputHash) return source;
      } catch { /* 参考图、服务或角色库已不可用，原授权不再有效。 */ }
    };
    const discard = () => {
      if (room.transitionImage(jobId, target, "discarded", now())) this.mediaChanged(room);
    };
    room.db.transaction(() => {
      const acceptedAt = now();
      room.queueImage(jobId, target, acceptedAt);
      this.mediaChanged(room, automatic && acceptedAt);
    })();
    // 每棒只有一个舞台图位，新请求取代同棒较早的不同配置或图层。
    this.cancelImages(id, turnId, revision);
    const work = Promise.resolve().then(async () => {
      const started = room.db.transaction(() => {
        if (!room.transitionImage(jobId, target, "generating", now())) return false;
        this.mediaChanged(room);
        return true;
      })();
      if (!started) return;
      this.publish(id);
      try {
        if (!currentSource()) return room.db.transaction(discard)();
        const image = await generate(controller.signal);
        room.db.transaction(() => {
          const source = currentSource();
          if (!source) return discard();
          if (!room.transitionImage(jobId, target, "succeeded", now())) return;
          source.scene = { ...storeRoomScene(room.db, source, target.layer, image.data, image.mediaType), inputHash: target.inputHash };
          room.update(source);
          this.mediaChanged(room);
        })();
      } catch (error) {
        const failed = room.db.transaction(() => {
          if (!currentSource()) return discard();
          if (room.transitionImage(jobId, target, "failed", now())) this.mediaChanged(room);
          return true;
        })();
        if (failed) throw error;
      } finally {
        if (!this.closed) this.publish(id);
      }
    }).finally(() => this.images.delete(key));
    this.images.set(key, { anchor: target, controller, promise: work });
    this.publish(id);
    return work;
  }
  sceneAsset(id: string, assetId: string) {
    // 保留历史图片，但只有未撤回且仍指向这一版本的发言可以读出。
    const asset = this.get(id).sceneAsset(assetId);
    if (!asset)
      throw new AppError(404, "ROOM_ASSET_NOT_FOUND", "房间图片不存在");
    return asset;
  }
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly typing = new Map<string, Map<string, number>>();
  private closed = false;
  private readonly directory: RoomDirectory;
  private readonly releaseActivity: (() => void) | undefined;
  constructor(private readonly deps: RoomDeps) {
    this.directory = new RoomDirectory(deps.index);
    const availability = new Map<string, boolean>();
    this.releaseActivity = deps.observeActivity?.(id => {
      deps.stageEvidence?.resumeRole(id);
      const active = deps.available(id);
      const wasActive = availability.get(id);
      if (wasActive === active) return;
      availability.set(id, active);
      for (const [roomId, room] of this.stores) {
        // 暂停后再恢复也可能回到相同的名单。只比当前集合会误认旧摘要和旧约仍然有效。
        const state = room.read(), latest = room.latest();
        const channel = state.channel ?? "scene";
        const channels = (["scene", "phone"] as const).filter(c =>
          audienceSeats(state, c, () => true).some(s => s.roleId === id));
        const prior = wasActive ?? (latest?.audienceSnapshot && latest.channel === channel &&
          latest.audienceSnapshot.audienceEpoch === (state.audienceEpoch ?? 0) ? latest.witnesses.includes(id) : active);
        if (!state.mobile && channels.length && active !== prior) {
          room.db.transaction(() => {
            room.audienceChanged(state, active ? "enter" : "leave", [id], "availability", channels);
            delete state.planned;
            this.changed(room, state);
          })();
          this.publish(roomId);
        }
        if (this.deciding.has(roomId) || this.timers.has(roomId)) this.reconsider(room, id);
      }
    });
  }
  private reconsider(room: RoomStore, roleId?: string) {
    const id = room.info.roomId;
    if (this.closed || this.running.has(id)) return;
    const state = room.read();
    if (!state.ready || (roleId && !state.seats.some(seat => seat.roleId === roleId && participates(state, seat, nextChannel(state))))) return;
    this.deciding.get(id)?.abort();
    this.deciding.delete(id);
    if (state.planned) {
      delete state.planned;
      this.changed(room, state);
      this.publish(id);
    }
    this.wake(id);
  }
  private readonly unavailable = new Map<string, AppError>();
  list() {
    return this.directory.list().map(item => {
      const failure = this.unavailable.get(item.roomId);
      return failure ? { ...item, unavailable: failure.code } : item;
    });
  }
  /** 目录只读公开棒次，不走玩家回看原稿，也不投影角色记忆、幕后往来或未读台词。 */
  summaries() {
    return this.list().map(item => {
      if (this.unavailable.has(item.roomId)) return item;
      try {
        const room = this.get(item.roomId);
        const state = room.read();
        const recent = room.recent(undefined, 2);
        const last = recent.at(-1);
        const shown = recent.reverse().find(turn => turn.kind === "user" || turn.sealed ||
          state.presented === anchor(turn) ||
          (turn.channel === "phone" && turn.kind === "role" && roomMessageRead(room, turn)));
        const members = state.seats.filter(seat => seat.present && this.deps.exists(seat.roleId))
          .map(seat => ({ roleId: seat.roleId, name: seat.name, assetId: seat.homeAssetId ?? seat.assetId }));
        return { ...item, summary: {
          members, premise: Array.from(state.premise ?? "").slice(0, 120).join(""),
          channel: state.channel ?? "scene", activityAt: last?.createdAt ?? item.createdAt,
          preview: shown ? Array.from(shown.name + " · " + shown.content.replace(/\s+/gu, " ").trim()).slice(0, 120).join("") : "",
          unread: !!last && shown !== last,
        } };
      } catch {
        // 个别房间损坏不能拦住其它房间。沿用目录的单房间重试入口。
        return { ...item, unavailable: "ROOM_PREVIEW_UNAVAILABLE" };
      }
    });
  }
  worldbooks(ids: string[]) {
    return { items: this.deps.worldbooks([...new Set(ids)].filter(id => this.deps.exists(id))) };
  }
  private resolveWorldbook(seats: RoomSeat[], ref?: RoomWorldbookRef | null) {
    if (!ref) return null;
    const book = this.deps.resolveWorldbook(seats.map(s => s.roleId), ref);
    if (!book) throw conflict("世界书已更新或不可用，请重新选择");
    return book;
  }
  setWorldbook(id: string, ref: RoomWorldbookRef | null, expectedVersion: number) {
    const room = this.get(id);
    room.db.transaction(() => {
      const state = room.read();
      if (state.version !== expectedVersion || state.ready || state.pending || room.latest()?.status === "generating")
        throw conflict("房间已更新或正在接话，请等本轮结束后再核对设置");
      state.sharedWorldbook = this.resolveWorldbook(state.seats, ref);
      this.changed(room, state);
    })();
    this.publish(id);
    return this.view(id);
  }
  create(name: string, ids: string[], director: DirectorBinding | null = null, policy: StageEvidencePolicy = "isolated",
      setup: RoomSetup = {}) {
    if (director)
      this.deps.validateDirector(director);
    const seats = [...new Set(ids)].map(id => this.deps.seat(id));
    const info = { metadataRevision: 0, roomId: randomUUID(), name, avatarId: setup.avatar ? randomUUID() : null,
      directorResourceId: director?.resourceId ?? null, directorModelName: director?.modelName ?? null, createdAt: this.deps.now().toISOString() };
    this.open(info, { seats, spatialState: initialSpace({ seats }), audienceEpoch: 0, used: 0, pending: null, presented: null, ready: false, version: 0, waitReason: null,
      ...(setup.dialogueMode === "chat" && !setup.premise?.trim() &&
        { ledger: publicRoomLedger(createEmptyWindowSceneState("chat")) }),
      channel: setup.channel ?? "scene", premise: setup.premise?.trim() ?? "",
      sharedWorldbook: this.resolveWorldbook(seats, setup.sharedWorldbook) }, policy);
    this.directory.add(info, setup.avatar);
    return this.view(info.roomId);
  }
  avatar(id: string, avatarId: string) {
    return this.directory.avatar(id, avatarId);
  }
  setAvatar(id: string, data: Buffer | null, revision: number) {
    this.directory.get(id);
    const info = this.directory.setAvatar(id, data ? { avatarId: randomUUID(), data } : null, revision);
    if (!info) throw conflict("房间信息有变动，请刷新后重新选择头像");
    const room = this.stores.get(id);
    if (room) {
      Object.assign(room.info, info);
      this.publish(id);
    }
    return info;
  }
  rename(id: string, name: string) {
    const room = this.get(id);
    // 名称只属于应用库索引。推进发言版本会使在途导演结果失效。
    const result = this.directory.rename(id, name);
    Object.assign(room.info, result);
    this.publish(id);
    return result;
  }
  setDirector(id: string, binding: DirectorBinding | null, revision: number) {
    this.directory.get(id);
    if (binding) this.deps.validateDirector(binding);
    const info = this.directory.setDirector(id, binding?.resourceId ?? null, binding?.modelName ?? null, revision);
    if (!info) throw conflict("房间设置已更新，请刷新后重试");
    const room = this.stores.get(id);
    if (room) {
      Object.assign(room.info, info);
      this.reconsider(room);
      this.publish(id);
    }
    return info;
  }
  private stageMetadata(room: RoomStore) {
    const state = room.stagePolicy();
    return { stageEvidencePolicy: state.policy, policyRevision: state.revision, policyUpdatedAt: state.updatedAt };
  }
  stageSettings(id: string) {
    const room = this.get(id);
    const suggestions = room.stagePolicy().policy === "isolated" ? [] :
      room.read().seats.flatMap(s => this.deps.exists(s.roleId) ? this.stageCandidates(s.roleId, id) : []);
    return { ...this.stageMetadata(room), suggestions };
  }
  setStagePolicy(id: string, policy: StageEvidencePolicy, expectedRevision: number) {
    const room = this.get(id);
    const updated = room.setStagePolicy(policy, expectedRevision, this.deps.now().toISOString());
    this.deps.stageEvidence?.policyChanged(room, updated);
    this.publish(id);
    return this.stageSettings(id);
  }
  stageCandidates(roleId: string, roomId?: string) {
    return this.deps.stageEvidence?.suggestions(roleId, id => this.get(id), roomId) ?? [];
  }
  decideStageCandidate(roleId: string, candidateId: string, action: "approve" | "reject") {
    if (!this.deps.stageEvidence) throw new AppError(503, "STAGE_REVIEW_UNAVAILABLE", "暂时无法核对阶段建议");
    return this.deps.stageEvidence.decide(roleId, candidateId, action, id => this.get(id));
  }
  private open(info: RoomIndex, initial?: State, policy?: StageEvidencePolicy) {
    const dir = join(this.deps.root, "rooms", info.roomId);
    const path = join(dir, "room.sqlite");
    if (initial) mkdirSync(dir, { recursive: true });
    else if (!existsSync(path)) throw new AppError(503, "ROOM_STORAGE_MISSING", "房间文件缺失，请恢复后重试");
    const room = new RoomStore(path, info, initial, policy);
    this.stores.set(info.roomId, room);
    return room;
  }
  private get(id: string) {
    const failure = this.unavailable.get(id);
    if (failure) throw failure;
    const cached = this.stores.get(id);
    if (cached)
      return cached;
    return this.open(this.directory.get(id));
  }
  /** 给已鉴权的手机用例共用房间连接，不作为对外读取入口。 */
  mobileStore(roomId: string): RoomStore {
    if (this.closed) throw new AppError(503, "ROOM_CLOSED", "房间服务已停止");
    return this.get(roomId);
  }
  mobileMemberExists(roleId: string): boolean { return this.deps.exists(roleId); }
  setMobileAuthority(check: (scope: MobileRoomScope) => boolean) {
    this.mobileAuthority = check;
  }
  private authorized(room: RoomStore, scope: MobileRoomScope) {
    if (this.closed || room.info.roomId !== scope.roomId || !validMobileRoomScope(scope)) return false;
    try { return this.mobileAuthority?.(scope) === true; }
    catch { return false; }
  }
  private mobileCast(state: State) {
    return state.seats.filter(seat => participates(state, seat, "phone") && this.deps.exists(seat.roleId));
  }
  private sameAudience(state: State, turn: RoomTurn) {
    const cast = this.mobileCast(state);
    return cast.length > 0 && cast.length === turn.mobileWitnesses?.length &&
      cast.every(s => turn.mobileWitnesses!.includes(s.roleId));
  }
  private publicSeat(s: RoomSeat) {
    return { roleId: s.roleId, name: s.name, present: s.present, assetId: s.assetId,
      ...(s.outfitId !== undefined && { outfitId: s.outfitId }),
      ...(s.homeAssetId !== undefined && { homeAssetId: s.homeAssetId }) };
  }
  history(id: string, before?: number, limit?: number, search?: RoomHistorySearch) {
    const { turns, nextBefore, originals } = this.get(id).playerPage(before, limit, search);
    return { nextBefore, turns: turns.map(source => {
      const original = originals.get(source.turnId);
      if (original && source.kind === "user" && !source.deleted) this.finish(source, original);
      // 对外字段白名单。新增原件证明、分区、跨端授权和个人席位绝不随对象展开。
      const { turnId, revision, seq, speakerRoleId, name, kind, trigger, content, segments, assetId, status,
        sealed, deliveryPending, createdAt, seatSnapshot } = source;
      const turn: RoomTurn = { turnId, revision, seq, speakerRoleId, name, kind, trigger, content, segments,
        assetId, status, sealed, deliveryPending, createdAt, witnesses: source.mobileWitnesses ?? source.witnesses };
      for (const key of ["channel", "advance", "explicitHandoff", "replyToTurnId", "replyToRevision", "beatIntent", "beatFunction",
        "addressedTo", "before", "afterLedger", "boundary", "scene", "deleted"] as const) {
        if (source[key] !== undefined) Object.assign(turn, { [key]: source[key] });
      }
      return { ...turn, audience: historicalAudience(source),
        ...(seatSnapshot ? { seatSnapshot: this.publicSeat(seatSnapshot) } : {}) };
    }) };
  }
  speechTurn(id: string, turnId: string, revision: number) {
    const turn = this.get(id).find(turnId);
    return turn && turn.audienceSnapshot?.playerWitnessed !== false && turn.channel !== "phone" && !turn.deleted && turn.revision === revision &&
      (turn.status === "completed" || (turn.status === "generating" && turn.segments.length > 0)) ? turn : undefined;
  }
  private seats(state: State, room?: RoomStore) {
    return state.seats.map(s => {
      const present = s.present && this.deps.exists(s.roleId);
      const available = this.deps.available(s.roleId);
      // 成员可以在场旁听，但只有具备可用对话模型的成员可以被点名。
      return { ...this.publicSeat(s), ...(room && { publicPosition: room.position(s.roleId) ?? {} }), present, available, canSpeak: present && available && this.deps.canSpeak(s.roleId),
        sceneJoined: present && participates(state, s, "scene"),
        scenePresent: present && participates(state, s, "scene") && inFocus(state, s.roleId), phonePresent: present && participates(state, s, "phone") };
    });
  }
  private desktopAudience(state: State, channel: MessageChannel) {
    return currentAudienceView(state, channel, audienceSeats(state, channel, id => this.deps.available(id)),
      id => this.deps.canSpeak(id));
  }
  private storySettings(state: State) {
    const book = state.sharedWorldbook;
    const audiences = { scene: this.desktopAudience(state, "scene"), phone: this.desktopAudience(state, "phone") };
    const pending = state.pending && (state.mobile
      ? currentAudienceView(state, "phone", this.mobileCast(state), id => this.deps.available(id) && this.deps.canSpeak(id))
      : audiences[nextChannel(state)]);
    return { channel: state.channel ?? "scene", spatialState: state.spatialState ?? initialSpace(state), premise: state.premise ?? "", ready: state.ready,
      audiences, pendingAudience: pending ? { ...pending, addressedIds: [state.pending!],
        originKind: state.mobile ? "restricted_mobile" as const : "desktop" as const } : null,
      sharedWorldbook: book ? { ...book, stale: !this.deps.worldbookCurrent(book) } : null };
  }
  view(id: string, previousVersion?: number) {
    const room = this.get(id);
    const state = room.read();
    // 单次提交最多封存上一棒并追加新棒。跨版本、首次连接和重连都发送最近一页。
    const incremental = previousVersion !== undefined && state.version === previousVersion + 1;
    const page = this.history(id, undefined, incremental ? 2 : 40);
    const last = page.turns.at(-1);
    return { ...room.info, ...this.stageMetadata(room), ...this.storySettings(state), version: state.version, mediaVersion: state.mediaVersion ?? 0,
      imageJob: last && !last.deleted ? room.imageJob(last) ?? null : null, ledger: state.ledger, boundary: state.boundary, used: state.used, pending: state.pending,
      pendingChannel: state.pending ? nextChannel(state) : null, presented: state.presented, waitReason: state.waitReason, ...page,
      ...(incremental ? { baseVersion: previousVersion } : {}),
      seats: this.seats(state, room) };
  }
  streamUpdate(id: string, previousVersion: number, previousMediaVersion?: number) {
    const room = this.get(id);
    const state = room.read();
    // 图片可回填两棒以外的历史，不能用仅含末两棒的增量代替。
    if (previousMediaVersion !== undefined && previousMediaVersion !== (state.mediaVersion ?? 0))
      return { event: "snapshot", data: this.view(id) } as const;
    if (state.version === previousVersion) return { event: "metadata", data: { ...room.info, version: state.version,
      ...this.stageMetadata(room), ...this.storySettings(state), seats: this.seats(state, room) } } as const;
    const data = this.view(id, previousVersion);
    return { event: data.baseVersion === undefined ? "snapshot" : "delta", data } as const;
  }
  subscribe(id: string, fn: () => void) {
    const room = this.get(id);
    this.events.on(id, fn);
    const release = this.deps.observeActivity?.(roleId => {
      if (!this.closed && room.read().seats.some(seat => seat.roleId === roleId)) fn();
    });
    return () => { release?.(); this.events.off(id, fn); };
  }
  isRunning(roleId: string) { return [...this.running.values()].some(job => job.roleId === roleId && !job.suspended); }
  hasWork(roleId: string) {
    return [...this.running.values()].some(job => job.roleId === roleId) || !!this.deps.stageEvidence?.hasWork(roleId);
  }
  private changed(room: RoomStore, state: State) {
    // 参与手机群聊与留在现场相互独立。离席后，迟到的演出或撤回快照也不能把旧站位带回来。
    if (state.ledger) {
      const present = state.seats.filter(seat => participates(state, seat, "scene") && inFocus(state, seat.roleId))
        .map(seat => seat.roleId);
      const current = withoutDepartedRoomSeats(state.ledger, present);
      if (current) state.ledger = current;
      else delete state.ledger;
    }
    state.version++;
    room.save(state);
  }
  private publish(id: string) { this.events.emit(id); }
  private appendUnit(room: RoomStore, turn: RoomTurn, unit: RoomPublishedSegment) {
    if (departedZone(turn)) throw new Error("ROOM_AUDIENCE_BOUNDARY");
    if (!validPublicationUnit(turn, unit, turn.segments.length, turn.content.length, room.info.roomId))
      throw new Error("ROOM_PUBLICATION_RANGE_INVALID");
    room.appendUnit(unit);
    turn.content += unit.sourceText;
    turn.segments.push(roomSegment(unit));
    if (unit.ordinal === 0) room.stageEffect(turn, "deliver", { witnesses: turn.witnesses });
  }
  private async publishSegment(room: RoomStore, expected: RoomTurn, signal: AbortSignal, unit: RoomPublishedSegment,
      guard: ReturnType<typeof projectRoomContext>) {
    if (this.closed || signal.aborted || unit.roomId !== room.info.roomId || unit.turnId !== expected.turnId ||
        unit.revision !== expected.revision || unit.speakerRoleId !== expected.speakerRoleId) return "stale" as const;
    const accepted = room.db.transaction(() => {
      const turn = room.latest();
      if (!turn || turn.deleted || turn.sealed || turn.status !== "generating" || departedZone(turn) || anchor(turn) !== anchor(expected) ||
          turn.segments.length !== unit.ordinal || unit.segmentId !== anchor(turn) + "/" + unit.ordinal) return false;
      guard.check(turn.content + unit.sourceText);
      this.appendUnit(room, turn, unit);
      room.update(turn);
      this.changed(room, room.read());
      // 当前写锁内只有经过校验的本棒增量。通知订阅者之前推进检查点，下一段仍复核外部变化。
      guard.published();
      return true;
    })();
    if (accepted) this.publish(unit.roomId);
    return accepted ? "accepted" as const : "stale" as const;
  }
  resumeTask(roleId: string, canRun: (taskId: string) => boolean): boolean {
    if (this.closed || !this.deps.available(roleId)) return false;
    for (const [id, task] of this.pendingTasks) {
      if (task.roleId !== roleId || this.running.has(id) || this.deciding.has(id)) continue;
      const room = this.get(id), turn = room.latest(), state = room.read();
      const readiness = this.deps.taskReady(task);
      if (task.roomId !== id || turn?.turnId !== task.turnId || turn.revision !== task.revision || turn.deleted || turn.sealed ||
          turn.status !== "generating" || turn.speakerRoleId !== roleId || readiness === "closed" ||
          !state.seats.some(s => s.roleId === roleId && participates(state, s, turn.channel ?? "scene")) ||
          state.seats.some(s => participates(state, s, turn.channel ?? "scene") && this.deps.available(s.roleId) && !turn.witnesses.includes(s.roleId))) {
        this.invalidateTask(room, task);
        continue;
      }
      if (readiness === "ready" && canRun(task.taskId)) {
        this.wake(id, task);
        return true;
      }
    }
    return false;
  }
  private invalidateTask(room: RoomStore, task: RoomTaskAnchor) {
    const id = room.info.roomId;
    this.pendingTasks.delete(id);
    const turn = room.latest();
    if (turn?.turnId === task.turnId && turn.revision === task.revision && turn.status === "generating") {
      const state = room.read();
      room.db.transaction(() => {
        this.stopUnfinishedTurn(room, state, turn, true);
        room.update(turn);
        this.changed(room, state);
      })();
      this.publish(id);
    }
    if (this.deps.exists(task.roleId)) this.deps.taskInvalidated(task);
  }
  end(id: string, key: string, expected?: Pick<RoomTurn, "turnId" | "revision">) {
    const operation = expected ? JSON.stringify(["end", expected.turnId, expected.revision]) : "end";
    return this.command(id, key, operation, (room, state) => {
      const last = room.latest();
      if (expected && (!last || last.turnId !== expected.turnId || last.revision !== expected.revision || last.deleted || last.sealed))
        throw conflict("房间发言已变化，请查看最新内容后再确认封存");
      if (last?.status === "generating")
        throw conflict("请等待当前发言结束");
      this.seal(room);
      delete state.mobile;
      state.presented = last ? anchor(last) : null;
      state.ready = false;
      delete state.activePlayerTurnId;
      delete state.advance;
      delete state.pendingChannel;
      state.pending = null;
      state.waitReason = "PLAYER";
    });
  }
  private seal(room: RoomStore) {
    const last = room.latest();
    if (!last || last.sealed)
      return;
    last.sealed = true;
    last.deliveryPending = !last.mobile && (last.status === "completed" || (last.status === "interrupted" && last.segments.length > 0)) &&
      last.witnesses.length > 0;
    if (last.deliveryPending) room.enqueue(last);
    if (last.deliveryPending && last.status === "completed" && last.audienceSnapshot?.playerWitnessed !== false) this.deps.stageEvidence?.seal(room, last);
    room.clearEffects(last);
    room.update(last);
  }
  private readonly deliveryRetries = new Map<string,ReturnType<typeof setTimeout>>();
  private deliver(room: RoomStore) {
    if (this.closed) return;
    const id = room.info.roomId;
    let failed = false;
    for (const roleId of room.pendingRoles()) {
      for (const { seq, revision, turn } of room.pending(roleId)) {
        try {
          if (!turn?.mobile && this.deps.exists(roleId)) {
            if (turn) this.deps.remember(roleId, room.info, turn);
            else this.deps.invalidateMirror?.(roleId, id, seq, revision);
          }
          room.acknowledge(roleId, seq, revision);
        } catch (error) {
          if (!failed && !this.deliveryRetries.has(id))
            console.warn("ROOM_MEMORY_DELIVERY_PENDING", id, error instanceof Error ? error.name : "STORAGE_ERROR");
          failed = true;
          break;
        }
      }
    }
    this.deps.stageEvidence?.deliver(room);
    if (!this.deliveryRetries.has(id) && room.pendingRoles().length) {
      this.deliveryRetries.set(id, setTimeout(() => {
        this.deliveryRetries.delete(id);
        try {
          this.deliver(room);
        } catch (error) {
          // 后台补投无法读取分库时保留待投项，下一次命令或重启再试。
          console.warn("ROOM_DELIVERY_READ_FAILED", id, error instanceof Error ? error.name : "STORAGE_ERROR");
        }
      }, failed ? 1000 : 0));
    }
  }
  private currentAudience(state: State, turn: RoomTurn) {
    if (turn.channel !== "phone" && turn.witnesses.some(id => departedAfter(state, turn, id))) return false;
    const listeners = audienceSeats(state, turn.channel ?? "scene", id => this.deps.available(id));
    const current = freezeAudience(state, turn.channel ?? "scene", listeners);
    if (turn.audienceSnapshot && turn.audienceSnapshot.scopeKey !== current.scopeKey) return false;
    return (state.audienceEpoch ?? 0) === (turn.audienceSnapshot?.audienceEpoch ?? 0) &&
      listeners.length === turn.witnesses.length && listeners.every(s => turn.witnesses.includes(s.roleId));
  }
  private audienceDetails(state: State, channel: MessageChannel, cast: RoomSeat[]) {
    const { zoneLabel, speakableIds, audienceEpoch } = currentAudienceView(state, channel, cast,
      id => this.deps.available(id) && this.deps.canSpeak(id));
    return { zoneLabel, speakableIds, audienceEpoch };
  }
  private makeTurn(state: State, kind: RoomTurn["kind"], trigger: RoomTurn["trigger"], seat?: RoomSeat): RoomTurn {
    const scope = state.mobile;
    const channel = state.channel ?? "scene";
    const cast = scope ? this.mobileCast(state) : audienceSeats(state, channel, id => this.deps.available(id));
    const audienceSnapshot = freezeAudience(state, channel, cast);
    return { turnId: randomUUID(), revision: 1, seq: 0, kind, trigger, speakerRoleId: seat?.roleId ?? null,
      channel: state.channel ?? "scene", ...(state.advance && { advance: state.advance }),
      ...(seat && !scope ? { preSeat: { ...seat }, seatSnapshot: { ...seat } } : {}), name: seat?.name ?? (kind === "user" ? "我" : "旁白"), assetId: seat?.assetId ?? null, content: "", segments: [],
      audienceDetails: this.audienceDetails(state, channel, cast),
      ...(channel === "scene" && { departureEpochs: departureEpochs(state, audienceSnapshot.witnessIds) }),
      ...(scope && { mobile: scope, mobileWitnesses: cast.map(s => s.roleId) }),
      status: "generating", witnesses: scope ? [] : [...audienceSnapshot.witnessIds], ...(!scope && { audienceSnapshot }),
      sealed: false, deliveryPending: false, createdAt: this.deps.now().toISOString() };
  }
  private finish(turn: RoomTurn, text: string, breaks: number[] = []) {
    turn.content = text;
    // 兼容整棒只返回无引号短答的角色。有对白标记时按剧场规则处理动作与旁白。
    const plainReply = turn.kind === "role" && !ROOM_SPEECH_MARKER.test(text);
    const mode = turn.channel === "phone" ? "phone" : turn.kind === "user" || plainReply ? "chat" : "story";
    turn.segments = segmentMessage(text, mode, breaks, turn.name).map(s => ({ ...s, segmentId: anchor(turn) + "/" + s.ordinal }));
    turn.status = "completed";
  }
  private projectInteractions(room: RoomStore, turn: RoomTurn, signals = roomInteractionSignals(turn)) {
    const observed = room.resolveObservation(turn);
    if (observed) room.interactions.record(observed, turn.status === "interrupted" ? roomInteractionSignals(observed) : signals,
      room.recent(undefined, ROOM_INTERACTION_WINDOW, true), this.deps.now().toISOString());
  }
  private commitActor(room: RoomStore, turn: RoomTurn, result: RoomActorResult) {
    if (!result.text.startsWith(turn.content)) throw new Error("ROOM_OUTPUT_PREFIX_CONFLICT");
    if (turn.channel === "phone") {
      // 短信与单聊一样整条验收后再发表，不发布舞台片段，也不改上次见面的衣装或位置。
      this.finish(turn, result.text);
      if (result.seat) turn.seatSnapshot = { ...result.seat };
      return;
    }
    for (const unit of result.tail ?? []) this.appendUnit(room, turn, unit);
    if (turn.segments.length) {
      const units = room.published(turn);
      if (!result.text.startsWith(turn.content) || units.length !== turn.segments.length ||
          units.map(u => u.sourceText).join("") !== turn.content ||
          units.some((u, i) => u.ordinal !== i || u.segmentId !== turn.segments[i]?.segmentId ||
            u.text !== result.text.slice(u.startOffset, u.endOffset))) throw new Error("ROOM_OUTPUT_PREFIX_CONFLICT");
      assertPublishedEnd(result.text, turn.content.length, "scene");
      turn.content = result.text;
      turn.status = "completed";
      if (result.ledger) turn.afterLedger = result.ledger;
      const last = turn.segments.at(-1)!;
      turn.assetId = last.assetId ?? turn.assetId;
      if (result.seat) turn.seatSnapshot = { ...result.seat, assetId: turn.assetId,
        homeAssetId: last.homeAssetId ?? null, outfitId: last.outfitId ?? result.seat.outfitId ?? null };
      return;
    }
    // V2 的角色执行已提交，但没有发布单元，按原有分段与演出快照补交。
    this.finish(turn, result.text, result.directives.map(d => d.offset));
    if(result.ledger)turn.afterLedger=result.ledger;
    const initialAsset = turn.preSeat?.assetId ?? turn.assetId;
    let previousAsset = initialAsset;
    if (result.seat)
      turn.seatSnapshot = { ...result.seat };
    let background: NonNullable<RoomTurn["segments"][number]["background"]> | undefined;
    let home = turn.preSeat?.homeAssetId;
    const takeDirectives = segmentDirectives(result.directives);
    let sprite: string | undefined, voice: string | undefined, outfit = turn.preSeat?.outfitId;
    for (const segment of turn.segments) {
      for (const item of takeDirectives(segment.endOffset ?? segment.startOffset! + segment.text.length)) {
        if (item.outfit && item.outfit !== outfit) {
          outfit = item.outfit;
          home = item.homeAssetId;
          sprite = home;
        }
        if (item.background)
          background = item.background;
        if (item.sprite) sprite = item.sprite;
        if (item.voice)
          voice = item.voice;
      }
      if(home)segment.homeAssetId=home;
      if (outfit)
        segment.outfitId = outfit;
      if (background)
        segment.background = background;
      if (sprite || initialAsset)
        segment.assetId = sprite || initialAsset!;
      const performance = segment.assetId ? result.spritePerformances?.[segment.assetId] : undefined;
      const { voiceEmotion, spriteMotion } = resolveSpritePerformance(performance, segment, voice);
      if (voiceEmotion) segment.voice = voiceEmotion;
      // 入场时已经显示的表情沿用语气，只有换图才起动作。
      if (spriteMotion && segment.assetId !== previousAsset) segment.spriteMotion = spriteMotion;
      previousAsset = segment.assetId ?? null;
    }
    turn.assetId = sprite ?? turn.assetId;
    if (turn.seatSnapshot) {
      turn.seatSnapshot.assetId = turn.assetId;
      turn.seatSnapshot.homeAssetId = home??null;
      if (outfit)
        turn.seatSnapshot.outfitId = outfit;
    }
  }
  mobilePrice(roomId: string) {
    return roomPrice(this.mobileCast(this.mobileStore(roomId).read()).map(s => this.deps.mobilePrice?.(s.roleId)));
  }

  stopRun(permit: MobileRoomRun, reason: "cancelled" | "expired" = "cancelled") {
    const id = permit.scope.roomId;
    if (this.permits.get(id) !== permit) return;
    this.permits.delete(id);
    permit.state = reason;
    const room = this.mobileStore(id), state = room.read(), last = room.latest();
    if (!state.mobile || !permit.matches(state.mobile)) return;
    const slot = last?.status === "generating" && last.mobile && permit.matches(last.mobile) ? this.running.get(id) : undefined;
    state.mobileRun = permit.checkpoint(last);
    this.stopMobile(room,state,last,"INTERRUPTED");
    if (slot?.mobileMeter) {
      slot.controller.abort();
      slot.mobileMeter.settleInterrupted?.();
    }
    this.publish(id);
  }

  interruptMobile(scope: MobileRoomScope, version: number, token: string,
      action: "pause" | "redirect", policy: "hold" | "useRemainingAllowance" | "confirmedSingleReply",
      text: string | undefined, record: (store: RoomStore, turn: RoomTurn) => void) {
    const id = scope.roomId, room = this.mobileStore(id), slot = this.running.get(id);
    const state = room.read(), last = room.latest(), permit = this.permits.get(id);
    const meter = slot?.mobileMeter;
    if (!slot || !meter || !last?.mobile || scope.action !== "send" || !this.authorized(room,scope) ||
        !sameMobileRoom(scope,last.mobile) || last.mobile.scopeVersion !== scope.scopeVersion ||
        last.mobile.audienceVersion !== scope.audienceVersion || !this.sameAudience(state,last) ||
        state.version !== version || turnToken(scope,last) !== token || last.status !== "generating" ||
        last.kind !== "role" || last.channel !== "phone" || last.speakerRoleId !== slot.roleId ||
        this.pendingTasks.has(id) || this.deciding.has(id) || state.redo || last.segments.length ||
        !state.mobile || !this.authorized(room,last.mobile) || slot.controller.signal.aborted) throw runChanged();
    if (policy === "useRemainingAllowance") {
      if (!permit?.matches(scope) || !permit.active || permit.expired || permit.calls >= permit.maxCalls ||
          !this.authorized(room,permit.scope)) throw runChanged();
      permit.check(this.mobilePrice(id));
    }
    if (policy === "confirmedSingleReply" && permit) throw runChanged();
    if (permit && policy !== "useRemainingAllowance") {
      permit.state = "paused";
      this.permits.delete(id);
    }
    // 先封住旧棒并推进代际，再中止并结算已收到的用量。旧流退出前不释放演员槽位。
    const sent = room.db.transaction(() => {
      if (permit) state.mobileRun = permit.checkpoint(last);
      this.stopUnfinishedTurn(room,state,last,true);
      room.update(last);
      this.changed(room,state);
      slot.controller.abort();
      meter.settleInterrupted?.();
      let turn: RoomTurn | undefined;
      if (action === "redirect" && text) {
        this.seal(room);
        state.mobile = scope;
        state.channel = "phone";
        state.used = 0;
        delete state.advance;
        delete state.exchange;
        turn = this.makeTurn(state,"user","user");
        turn.before = sceneBefore(room, state, turn);
        this.finish(turn,text);
        room.insert(turn);
        publishMobileTurn(room,turn);
        state.activePlayerTurnId = turn.turnId;
        state.presented = anchor(turn);
        state.ready = policy !== "hold";
        state.waitReason = state.ready ? null : "PLAYER";
        record(room,turn);
        room.save(state);
      }
      return turn;
    })();
    this.publish(id);
    return sent?.turnId;
  }

  mobileCommand<T>(scope: MobileRoomScope, command: MobileRoomCommand, callbacks: MobileRoomCallbacks<T>, permit?: MobileRoomRun): T {
    const id = scope.roomId, room = this.mobileStore(id);
    const outcome = room.db.transaction(() => {
      // 同一提交的重放不受后续调度版本、忙碌状态影响，也不能绕开当前授权。
      const replay = callbacks.replay(room);
      if (command.kind !== scope.action || !this.authorized(room, scope))
        throw new AppError(403, "MOBILE_ROOM_DENIED", "没有此项群聊权限");
      if (replay !== undefined) return { value: replay, duplicate: true };
      callbacks.validate?.(room);
      const state = room.read(), last = room.latest(), cast = this.mobileCast(state);
      const targets = validateMobileCommand(room, state, last, scope, command, cast,
        roleId => this.deps.available(roleId) && this.deps.canSpeak(roleId));
      const unread = last && !last.deleted && !last.sealed && last.status === "completed" && state.presented !== anchor(last);
      const visible = last && mobileRoomVisible(last, scope, cast.map(s => s.roleId));
      if (state.ready || state.redo || state.pending || state.pendingChannel || state.planned ||
          this.deciding.has(id) || this.running.has(id) || this.pendingTasks.has(id) || last?.status === "generating" ||
          [...this.typing.get(id)?.values() ?? []].some(until => until > Date.now()) ||
          this.permits.has(id) || (unread && (!visible || command.kind === "continue" && !permit)))
        throw new AppError(409, "MOBILE_ROOM_BUSY", "请等待当前发言结束或在电脑上处理");
      if (permit) state.mobileRun = permit.checkpoint();
      else delete state.mobileRun;
      state.mobile = scope;
      state.channel = "phone";
      state.used = 0;
      delete state.exchange;
      state.ready = true;
      state.waitReason = null;
      delete state.activePlayerTurnId;
      delete state.advance;
      let sent: RoomTurn | undefined;
      if (command.kind === "send") {
        this.seal(room);
        sent = this.makeTurn(state, "user", "user");
        sent.before = sceneBefore(room, state, sent);
        if (targets?.length) sent.addressedTo = targets;
        if (command.replyTo) {
          sent.replyToTurnId = command.replyTo.turnId;
          sent.replyToRevision = command.replyTo.revision;
        }
        this.finish(sent, command.text);
        room.insert(sent);
        publishMobileTurn(room, sent);
        delete state.departedSinceTurn;
        state.sceneScope = { witnesses: state.sceneScope?.witnesses ?? [], paused: true };
        state.activePlayerTurnId = sent.turnId;
        state.presented = anchor(sent);
      } else if (command.kind === "nominate") {
        // 已明确核对原文版本的点名同时接过末棒。仅有点名权限时也能接续，不产生自由发言。
        if (unread && last.kind === "role") {
          state.presented = anchor(last);
          markRoomMessages(room, [{ messageId: last.turnId, revision: last.revision, sender: "role" }]);
        }
        state.pending = command.roleId;
        state.pendingChannel = "phone";
      } else {
        state.advance = { kind: command.expected ? "continue" : "opening", afterSequence: last?.seq ?? 0 };
      }
      this.changed(room, state);
      return { value: callbacks.record(room, sent), duplicate: false };
    })();
    if (!outcome.duplicate) {
      if (permit) {
        this.permits.set(id,permit);
        permit.watch(() => {
          if (!this.closed && this.permits.get(id) === permit) {
            try { this.stopRun(permit, "expired"); }
            catch { this.running.get(id)?.controller.abort(); this.permits.delete(id); }
          }
        });
      }
      this.deliver(room);
      this.publish(id);
      this.wake(id);
    }
    return outcome.value;
  }
  private command(id: string, key: string, operation: string, fn: (room: RoomStore, state: State) => void | false,
      afterCommit?: () => void) {
    const room = this.get(id);
    const changed = room.db.transaction(() => {
      const old = room.operation(key);
      if (old) {
        if (old.operation !== operation)
          throw conflict("请求编号已用于其他操作");
        return false;
      }
      const state = room.read();
      const modified = fn(room, state) !== false;
      if (modified) {
        delete state.planned;
        this.changed(room, state);
      }
      room.record(key, operation);
      return modified;
    })();
    if (changed) {
      afterCommit?.();
      this.deciding.get(id)?.abort();
      this.deciding.delete(id);
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
      this.failures.delete(id);
      const task = this.pendingTasks.get(id);
      if (task) {
        const current = room.latest(), state = room.read();
        if (current?.turnId !== task.turnId || (!current.mobile && !this.currentAudience(state, current)) ||
            !state.seats.some(s => s.roleId === task.roleId && participates(state, s, current.channel ?? "scene")))
          this.invalidateTask(room, task);
      }
      this.deliver(room);
      this.publish(id);
      this.wake(id);
    }
    return this.view(id);
  }
  submit(id: string, key: string, original: string, channel?: MessageChannel, expected: ExpectedAudience = {}) {
    const visible = channel === "phone" ? original : publicRoomSceneText(original);
    const operation = visible !== original ? JSON.stringify(["player", channel, createHash("sha256").update(original).digest("hex")]) :
      channel ? JSON.stringify(["send", channel, original]) : "send:" + original;
    return this.command(id, key, operation, (room, state) => {
      const last = room.latest();
      if (last?.status === "generating") {
        last.status = "interrupted";
        this.applyDeparture(room, state, last);
        room.clearEffects(last);
        room.update(last);
        this.projectInteractions(room, last);
      }
      // 插话可能先结算已发表的离场动作。在同一写事务内核对最终听众，冲突时连同中断一起回滚。
      if (expected.expectedAudienceEpoch !== undefined || expected.expectedAudienceKey !== undefined || expected.zoneId !== undefined) {
        const actual = this.desktopAudience(state, channel ?? state.channel ?? "scene");
        if (expected.expectedAudienceEpoch !== undefined && actual.audienceEpoch !== expected.expectedAudienceEpoch ||
            expected.expectedAudienceKey !== undefined && actual.audienceKey !== expected.expectedAudienceKey ||
            expected.zoneId !== undefined && actual.zoneId !== expected.zoneId)
          throw new AppError(409, "ROOM_AUDIENCE_CHANGED", "发送范围已变化，请核对最新听众后重新发送。");
      }
      this.seal(room);
      delete state.mobile;
      if (channel) state.channel = channel;
      delete state.advance;
      delete state.pendingChannel;
      const turn = this.makeTurn(state, "user", "user");
      const text = turn.channel === "phone" ? original : visible;
      if (!text) {
        turn.witnesses = [];
        turn.audienceSnapshot = freezeAudience(state, turn.channel ?? "scene", []);
      }
      turn.replyToTurnId = last && !last.mobile && !last.deleted && sharedWith(last.witnesses, turn.witnesses) &&
        last.audienceSnapshot?.playerWitnessed !== false && room.resolveObservation(last) ? last.turnId : null;
      // 重演后玩家接的可能是第 2 版甚至更晚。回看省略物件的短答时仍要能核对实际原件。
      if (turn.replyToTurnId && last) turn.replyToRevision = last.revision;
      turn.before = sceneBefore(room, state, turn);
      if (turn.channel === "phone") state.sceneScope = { witnesses: state.sceneScope?.witnesses ?? [], paused: true };
      const cast = turn.before.cast ?? [];
      const { targets } = playerAddress(text, cast);
      if (targets.length) turn.addressedTo = targets;
      const addressed = afterRoomVocative(text, cast);
      const scene = turn.channel === "phone" ? "" : addressed ?? text;
      const arrival = scene ? statedRoomArrival(scene) : undefined;
      const elapsed = scene && !arrival ? statedRoomElapsed(scene) : undefined;
      if (turn.channel !== "phone" && (arrival || elapsed || startsLaterScene([{ content: text }]) ||
          (addressed && startsLaterScene([{ content: addressed }])))) {
        turn.boundary = state.boundary = {
          sourceTurnId: turn.turnId, sourceRevision: turn.revision,
          generation: (state.boundary?.generation ?? 0) + 1, reason: "explicit_later_scene",
          ...(arrival && { declaredPlace: true as const }),
        };
        if (state.spatialState) {
          state.spatialState.generation = state.boundary.generation;
          turn.audienceSnapshot = freezeAudience(state, "scene", cast);
        }
        // 换幕或换地立即使尚未消费的回场持物凭据失效，避免新幕场记继承旧持物或残留有效凭据。
        const returning = new Map(Object.entries(state.reentry ?? {})
          .filter(([, entry]) => entry.returnEpoch !== undefined)
          .map(([roleId, entry]) => [roleId, entry.departureEpoch]));
        if (returning.size) {
          visibleCarry(state, turn.before.ledger, returning, new Date(turn.createdAt), turnId => room.find(turnId), true);
        }
        const ledger = preparePublicRoomScene(turn.before.ledger, state.seats, true, elapsed ? { storyTime: elapsed } : arrival);
        if (ledger) turn.afterLedger = state.ledger = ledger;
        if (arrival) {
          if (arrival.location && turn.audienceDetails && state.spatialState?.zones.find(z =>
              z.zoneId === state.spatialState?.focusZoneId)?.name === "现场") turn.audienceDetails.zoneLabel = arrival.location;
          // 此刻公开写下的新地点对本幕成员可见，上一幕只用原快照撤销。
          state.sceneScope = { witnesses: turn.witnesses, paused: false };
          if (ledger?.timeAndScene.location !== turn.before.background?.location)
            state.background = null;
        }
      }
      this.finish(turn, text);
      room.insert(turn, text === original ? undefined : original);
      delete state.departedSinceTurn;
      if (text) {
        this.projectInteractions(room, turn);
        state.activePlayerTurnId = turn.turnId;
        state.activePlayerRevision = turn.revision;
      } else delete state.activePlayerTurnId;
      state.used = 0;
      delete state.exchange;
      state.redo = null;
      state.pending = null;
      state.presented = anchor(turn);
      state.ready = !!text;
      state.waitReason = text ? null : "PLAYER";
    }, () => {
      this.typing.delete(id);
      this.running.get(id)?.controller.abort();
    });
  }
  nominate(id: string, key: string, roleId: string, turnId: string | null, revision: number | null, channel?: MessageChannel) {
    const operation = JSON.stringify(["nominate", roleId, turnId, revision, ...(channel ? [channel] : [])]);
    return this.command(id, key, operation, (room, state) => {
      const last = room.latest();
      if ((last?.turnId ?? null) !== turnId || (last?.revision ?? null) !== revision)
        throw conflict("房间已有新发言，请重新点名");
      if (!state.seats.some(s => s.roleId === roleId && participates(state, s, channel)) ||
          ((channel ?? state.channel ?? "scene") === "scene" && !inFocus(state, roleId)) ||
          !this.deps.available(roleId) || !this.deps.canSpeak(roleId))
        throw conflict("角色当前不可点名");
      // 交还后点名或跨渠道预点名是新的邀请，不能把上一次点击“继续”或旧点名当成本棒指令。
      if (state.mobile || state.waitReason === "PLAYER" || channel && channel !== (state.channel ?? "scene")) {
        delete state.mobile;
        delete state.advance;
        delete state.activePlayerTurnId;
      }
      if (state.exchange) state.exchange.endedBy = "takeover";
      state.pending = roleId;
      if (channel) state.pendingChannel = channel;
      else delete state.pendingChannel;
      // 撤回、失败和中断后没有可等待的末段确认，点名可以直接接续之前的有效发言。
      state.ready = !last || !!last.deleted || last.status === "failed" || last.status === "interrupted" ||
        state.presented === anchor(last) || state.redo === last.turnId;
      state.waitReason = null;
    });
  }
  /** 旧客户端只传末段编号。重发同一确认在换棒后也应成功。 */
  presented(id: string, turnId: string, revision: number, segmentId: string) {
    const room = this.get(id);
    const previous = room.find(turnId);
    if (!previous || previous.revision !== revision || previous.status !== "completed" ||
        previous.segments.at(-1)?.segmentId !== segmentId) throw conflict("只能确认当前发言的末段");
    return this.progress(id, "legacy", { turnId, revision, throughOrdinal: previous.segments.length - 1,
      finalSegmentId: segmentId }, room.read().version);
  }
  /** 手机读游标与发言推进分开。只有可见末段的显式确认可以把本棒交给受限调度。 */
  mobilePresented(scope: MobileRoomScope, turnId: string, revision: number, segmentId: string, expectedVersion: number): boolean {
    const id = scope.roomId, room = this.mobileStore(id);
    const handoff = room.db.transaction(() => {
      if (scope.action !== "continue" || !this.authorized(room, scope))
        throw new AppError(403, "MOBILE_ROOM_DENIED", "没有继续群聊的权限");
      const turn = roomPhoneRows(room, scope, { turnId })[0]?.turn, state = room.read();
      if (!turn || turn.kind !== "role" || turn.revision !== revision ||
          !mobileRoomVisible(turn, scope, this.mobileCast(state).map(s => s.roleId)) ||
          !segmentId || turn.segments.at(-1)?.segmentId !== segmentId)
        throw new AppError(409, "MOBILE_ROOM_CHANGED", "发言已更新，请刷新后确认末段");
      if (turn.sealed || state.presented === anchor(turn)) return false;
      if (state.version !== expectedVersion || room.latest()?.turnId !== turnId || state.redo ||
          state.ready || state.pending || state.channel !== "phone")
        throw new AppError(409, "MOBILE_ROOM_CHANGED", "本轮发言已变化，请刷新");
      room.progress("mobile:" + scope.chatId, { turnId, revision, finalSegmentId: segmentId,
        throughOrdinal: turn.segments.length - 1 }, this.deps.now().toISOString());
      markRoomMessages(room, [{ messageId: turnId, revision, sender: "role" }]);
      delete state.mobileRun; // 手机显式交棒是新的单次授权
      state.mobile = scope;
      state.presented = anchor(turn);
      state.ready = true;
      this.changed(room, state);
      return true;
    })();
    if (handoff) {
      this.publish(id);
      this.wake(id);
    }
    return handoff;
  }
  progress(id: string, clientId: string, position: RoomPresentationProgress, expectedVersion?: number) {
    const room = this.get(id);
    const { turnId, revision, throughOrdinal, finalSegmentId } = position;
    const handoff = room.db.transaction(() => {
      const turn = room.find(turnId);
      if (!turn || turn.deleted || turn.revision !== revision || !Number.isSafeInteger(throughOrdinal) ||
          throughOrdinal < 0 || throughOrdinal >= turn.segments.length ||
          (turn.status !== "completed" && turn.status !== "generating")) throw conflict("阅读位置已失效");
      room.progress(clientId, position, this.deps.now().toISOString());
      if (!finalSegmentId || turn.status !== "completed" || turn.sealed || turn.kind === "user" ||
          throughOrdinal !== turn.segments.length - 1 || turn.segments[throughOrdinal]?.segmentId !== finalSegmentId ||
          room.latest()?.turnId !== turnId) return false;
      const state = room.read();
      if (state.presented === anchor(turn) || state.version !== expectedVersion || state.redo) return false;
      if (turn.channel === "phone" && turn.kind === "role")
        markRoomMessages(room, [{ messageId: turnId, revision, sender: "role" }]);
      state.presented = anchor(turn);
      // 阅读只确认展示。手机连发由存活的许可推进，桌面显式点名另行处理。
      if (!turn.mobile || state.pending) state.ready = true;
      else if (!this.permits.get(id)?.active) {
        state.ready = false;
        state.waitReason ??= "PLAYER";
      }
      this.changed(room, state);
      return true;
    })();
    if (handoff) {
      this.publish(id);
      this.wake(id);
    }
    return this.view(id);
  }
  resume(id: string, key: string, channel?: MessageChannel) {
    return this.command(id, key, channel ? "continue:" + channel : "continue", (room, state) => {
      const t = room.latest();
      if (t && (t.status === "generating" || (!t.deleted && t.status === "completed" && state.presented !== anchor(t))))
        throw conflict("请先读完当前发言");
      if (state.waitReason === "ROLE_UNAVAILABLE" || state.waitReason === "ACTOR_FAILED" || state.waitReason === "INTERRUPTED") {
        // 旧房间可能还保留上次未能兑现的预点名。用户主动继续时交还自由接话。
        state.pending = null;
        delete state.pendingChannel;
      }
      if ((state.ready && !state.waitReason) || state.pending)
        throw conflict("已经有人准备接话，请先等待本轮结束");
      if (channel) state.channel = channel;
      delete state.mobile;
      const latest = room.recent(undefined, 1, true).at(-1);
      state.advance = { kind: latest ? "continue" : "opening", afterSequence: latest?.seq ?? 0 };
      delete state.activePlayerTurnId;
      state.used = 0;
      delete state.exchange;
      state.ready = true;
      state.waitReason = null;
    });
  }
  revise(id: string, key: string, turnId: string, revision: number, operation: "retract" | "regenerate") {
    return this.command(id, key, JSON.stringify([operation, turnId, revision]), (room, state) => {
      const t = room.latest();
      if (!t || t.turnId !== turnId || t.revision !== revision || t.sealed || t.deleted || t.status === "generating")
        throw conflict("只能修改尚未封存的末棒");
      if (operation === "regenerate" && (!t.speakerRoleId ||
          !state.seats.some(s => s.roleId === t.speakerRoleId && participates(state, s, t.channel ?? "scene")) ||
          !this.deps.available(t.speakerRoleId)))
        throw conflict("原发言人当前无法重演");
      if (operation === "regenerate" && t.mobile) {
        if (!this.authorized(room, t.mobile) || !this.sameAudience(state, t))
          throw conflict("手机群聊权限或参与人已变化，无法重演");
        delete state.mobileRun;
        state.mobile = t.mobile;
      } else delete state.mobile;
      state.presented = null;
      state.pending = null;
      delete state.pendingChannel;
      // V3 投递回执同时承载旧修订的补偿。提交后逐库处理，断电后按原序号和修订幂等重放。
      if (!t.mobile) room.enqueue(t);
      room.invalidate(t, this.deps.now().toISOString());
      if (t.mobile) invalidateMobileRoom(room, undefined, t.turnId);
      if (t.priorSpace && state.spatialState?.revision === t.priorSpace.revision + 1 && t.speakerRoleId) {
        state.spatialState = t.priorSpace;
        room.audienceChanged(state, "restore", [t.speakerRoleId], anchor(t));
        delete t.priorSpace;
      }
      resetRevision(state, t);
      if (operation === "retract") {
        delete t.boundary;
        t.deleted = true;
        t.sealed = true;
        state.ready = false;
        state.redo = null;
        state.waitReason = "PLAYER";
        if ((t.budgetEvent || t.trigger === "director") && t.status === "completed") refundBeat(state,t);
      } else {
        // 受理重演时立即换版。即便原角色仍忙，旧语音和图片回调也不得生效。
        if (t.status !== "completed") {
          const event = t.budgetEvent;
          if (event && event.before.exchangeId === state.exchange?.exchangeId) {
            state.exchange = structuredClone(event.before);
            spendBeat(state,t,event.type,event.ordered,event.direct);
          } else if (t.trigger === "director") state.used++;
        }
        if (!t.mobile && !this.currentAudience(state, t)) {
          const channel = t.channel ?? "scene";
          const listeners = audienceSeats(state, channel, id => this.deps.available(id));
          if (!listeners.some(s => s.roleId === t.speakerRoleId)) throw conflict("发言人已离开当前分区");
          t.audienceSnapshot = freezeAudience(state, channel, listeners);
          t.audienceDetails = this.audienceDetails(state, channel, listeners);
          t.witnesses = [...t.audienceSnapshot.witnessIds];
          t.addressedTo = (t.addressedTo ?? []).filter(id => id === "player" || t.witnesses.includes(id));
          delete t.beatIntent;
          delete t.beatFunction;
          delete t.replyToTurnId;
          delete t.replyToRevision;
          t.before = sceneBefore(room, state, t);
        }
        if (t.channel !== "phone") {
          t.departureEpochs = departureEpochs(state, t.witnesses);
          delete state.departedSinceTurn;
        }
        t.revision++;
        t.status = "generating";
        state.redo = t.turnId;
        state.ready = true;
        state.waitReason = null;
      }
      room.update(t);
    }, () => this.cancelImages(id, turnId, revision));
  }
  /** 显式分组使用房间版本与幂等键。地点同名不合并，只有引用已有分区编号才是汇合。 */
  move(id: string, key: string, expectedVersion: number, move: RoomMove) {
    return this.command(id, key, JSON.stringify(["move", expectedVersion, move]), (room, state) => {
      if (state.version !== expectedVersion) throw conflict("现场已变化，请刷新后再移动");
      if (move.members.some(id => id !== "player" && !state.seats.some(s => s.roleId === id && participates(state, s, "scene"))))
        throw conflict("只能移动现场成员");
      const prior = state.spatialState ?? initialSpace(state);
      const next = moveMembers(prior, move, randomUUID());
      if (!next) throw conflict("分区或成员无效");
      const joined = state.seats.filter(s => participates(state, s, "scene"));
      const leaving = joined.filter(s => inFocus(state, s.roleId) && !inFocus({ spatialState: next }, s.roleId));
      for (const seat of leaving) leaveScene(state, seat, room.latestSceneSource(), this.deps.now());
      state.spatialState = next;
      room.audienceChanged(state, "zoneId" in move.destination ? "reunite" : "move", move.members, key);
      if (state.pending && nextChannel(state) === "scene" && !inFocus(state, state.pending)) {
        state.pending = null;
        delete state.pendingChannel;
      }
      if (!state.mobile && nextChannel(state) === "scene") {
        delete state.activePlayerTurnId;
        state.ready = false;
        state.waitReason = "PLAYER";
      }
      // 原地留下的成员可以接续本区现场。换焦点或扩大听众时，不转交此前的账本。
      const present = audienceSeats(state, "scene", id => this.deps.available(id)).map(s => s.roleId);
      if (prior.focusZoneId !== next.focusZoneId || !sharedWith(state.sceneScope?.witnesses ?? [], present)) {
        delete state.ledger;
        state.background = null;
        state.sceneScope = { witnesses: [], paused: true };
      }
      for (const seat of joined) if (!inFocus({ spatialState: prior }, seat.roleId) && inFocus(state, seat.roleId))
        returnToScene(state, seat, this.deps.now(), source => room.find(source));
    });
  }
  setPublicPosition(id: string, key: string, roleId: string, expectedVersion: number, input: RoomPublicPosition) {
    const position = publicPosition(input);
    return this.command(id, key, JSON.stringify(["public-position",roleId,expectedVersion,position]), (room,state) => {
      if (state.version !== expectedVersion || !state.seats.some(s => s.roleId === roleId))
        throw conflict("房间成员已变化，请刷新后再修改");
      room.setPosition(roleId,position);
    });
  }
  presence(id: string, key: string, roleId: string, present: boolean, channel?: MessageChannel) {
    return this.command(id, key, JSON.stringify(["presence", roleId, present, ...(channel ? [channel] : [])]), (room, state) => {
      let seat = state.seats.find(s => s.roleId === roleId);
      const scene = !!seat && participates(state, seat, "scene");
      const phone = !!seat && participates(state, seat, "phone");
      const nextScene = channel === "phone" ? scene : present;
      const nextPhone = channel === "scene" ? phone : present;
      if (scene === nextScene && phone === nextPhone) return false as const;
      if (seat && scene && !nextScene) leaveScene(state, seat, room.latestSceneSource(), this.deps.now());
      if (!seat) {
        seat = this.deps.seat(roleId);
        state.seats.push(seat);
      }
      if (state.spatialState && !Object.hasOwn(state.spatialState.assignments, roleId))
        state.spatialState.assignments[roleId] = state.spatialState.focusZoneId;
      const channels = (["scene", "phone"] as const).filter(c => c === "scene" ? scene !== nextScene : phone !== nextPhone);
      room.audienceChanged(state, present ? "enter" : "leave", [roleId], key, channels);
      seat.present = nextScene || nextPhone;
      if (nextScene === nextPhone) delete state.channelOnly?.[roleId];
      else (state.channelOnly ??= {})[roleId] = nextScene ? "scene" : "phone";
      if (!scene && nextScene) returnToScene(state, seat, this.deps.now(), source => room.find(source));
      if (state.pending === roleId && !participates(state, seat, nextChannel(state))) {
        state.pending = null;
        delete state.pendingChannel;
      }
      if (phone !== nextPhone) invalidateMobileRoom(room);
      if (state.mobile && state.ready && !state.redo && phone !== nextPhone) {
        // 等候期间名单改变，不能把原点名改派给别人，或将原消息转交给新成员。
        state.pending = null;
        delete state.pendingChannel;
        state.ready = false;
        state.waitReason = "INTERRUPTED";
      }
      return;
    });
  }
  input(id: string, client: string, active: boolean) {
    this.get(id);
    const clients = this.typing.get(id) ?? new Map<string, number>();
    if (active) this.warmController?.abort();
    if (active)
      clients.set(client, Date.now() + 1000);
    else
      clients.delete(client);
    this.typing.set(id, clients);
    const task = this.pendingTasks.get(id);
    if (task) this.deps.idle(task.roleId);
    else this.wake(id);
  }
  private later(id: string, ms: number) {
    if (this.closed || this.timers.has(id))
      return;
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      const task = this.pendingTasks.get(id);
      if (task) this.deps.idle(task.roleId);
      else this.wake(id);
    }, ms));
  }
  private scheduleFailure(id: string, error: unknown) {
    if (this.closed) return;
    const failures = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, failures);
    const delayMs = Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6));
    console.warn("ROOM_SCHEDULER_FAILED", id, { failures, delayMs,
      code: error instanceof Error && "code" in error ? error.code : "UNKNOWN" });
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.later(id, delayMs);
  }
  private wake(id: string, continuation?: RoomTaskAnchor) {
    if (this.failures.has(id) && this.timers.has(id)) return;
    try {
      this.startTurn(id, continuation);
    } catch (error) {
      this.scheduleFailure(id, error);
    }
  }
  private stopMobile(room: RoomStore, state: State, last: RoomTurn | undefined, reason: string) {
    room.db.transaction(() => {
      if (last?.mobile && last.status === "generating") {
        this.stopUnfinishedTurn(room, state, last, true);
        room.update(last);
      }
      state.ready = false;
      state.pending = state.redo = null;
      delete state.pendingChannel;
      delete state.planned;
      state.waitReason = reason;
      this.changed(room, state);
    })();
  }
  /** 沿用房间的角色占位、退避和发言表。手机授权没有导演、私聊上下文、工具任务或图片入口。 */
  private startMobileTurn(room: RoomStore, state: State, last: RoomTurn | undefined, redo: RoomTurn | null) {
    const scope = state.mobile, id = room.info.roomId;
    const permit = this.permits.get(id);
    const end = (reason: string) => {
      if (permit) {
        this.permits.delete(id);
        if (permit.active) permit.state = reason === "PLAYER" ? "waitingForUser" : "cancelled";
        state.mobileRun = permit.checkpoint(last);
      }
      this.stopMobile(room, state, last, reason);
      this.publish(id);
    };
    if (state.mobileRun && state.mobileRun.runId !== permit?.runId) return end("INTERRUPTED");
    if (!scope || !this.authorized(room, scope) || nextChannel(state) !== "phone" ||
        (redo && (!redo.mobile || !sameMobileRoom(scope, redo.mobile) || !this.sameAudience(state, redo))))
      return end("INTERRUPTED");
    if (permit) {
      if (!permit.matches(scope) || !this.authorized(room,permit.scope)) return end("INTERRUPTED");
      try { permit.check(this.mobilePrice(id)); } catch { return end("INTERRUPTED"); }
    }
    const cast = this.mobileCast(state);
    const plan = mobileRoomPlan(room, state, scope, cast, redo,
      roleId => this.deps.available(roleId) && this.deps.canSpeak(roleId));
    if (!plan) return end(state.pending || redo ? "ROLE_UNAVAILABLE" : "PLAYER");
    const { seat, manual, recent, replyTo } = plan, { roleId } = seat;
    if (this.isRunning(roleId) || this.deps.busy(roleId)) {
      if (state.waitReason !== "ROLE_BUSY") {
        state.waitReason = "ROLE_BUSY";
        this.changed(room, state);
        this.publish(id);
      }
      this.later(id, 500);
      return;
    }
    const turn = redo ?? this.makeTurn(state, "role", manual ? "nomination" : "director", seat);
    room.db.transaction(() => {
      if (room.read().version !== state.version || !this.authorized(room, scope))
        throw conflict("手机群聊授权已变化");
      if (permit) state.mobileRun = permit.checkpoint(turn);
      if (!redo) {
        turn.before = sceneBefore(room, state, turn);
        if (replyTo) {
          turn.replyToTurnId = replyTo.turnId;
          turn.replyToRevision = replyTo.revision;
          turn.addressedTo = [replyTo.speakerRoleId ?? "player"];
          turn.inferredAudience = plan.inferredAudience;
        }
        this.seal(room);
        room.insert(turn);
        delete state.departedSinceTurn;
        if (!manual) state.used++;
      }
      state.pending = state.redo = null;
      delete state.pendingChannel;
      state.waitReason = null;
      state.ready = false;
      this.changed(room, state);
    })();
    const controller = new AbortController();
    const mobileMeter: MobileActorMeter = {};
    this.running.set(id, { roleId, controller, suspended: false, mobileMeter });
    const generation = state.version;
    const current = () => {
      if (this.running.get(id)?.controller !== controller || room.read().version !== generation ||
          permit && (this.permits.get(id) !== permit || !permit.active || permit.expired)) return false;
      if (controller.signal.aborted || !this.deps.available(roleId) || !this.authorized(room, scope)) return false;
      const latest = room.latest();
      return !!latest?.mobile && latest.status === "generating" && anchor(latest) === anchor(turn) &&
        sameMobileRoom(scope, latest.mobile) && this.sameAudience(room.read(), latest);
    };
    let dispatched = false;
    const checkCurrent = () => {
      if (!current() || dispatched) throw conflict("手机群聊授权已变化");
      if (permit) {
        if (this.permits.get(id) !== permit || !this.authorized(room,permit.scope)) throw runChanged();
        permit.reserve(this.mobilePrice(id));
      }
      dispatched = true;
    };
    const job = Promise.resolve().then(async () => {
      let result: RoomActorResult | undefined;
      try {
        if (!current()) throw runChanged();
        const text = await this.deps.mobileActor(mobileActorInput(seat, cast, recent, controller.signal), checkCurrent, mobileMeter);
        if (permit && !dispatched) checkCurrent();
        result = { text, directives: [] };
      } catch {
        // 收到异常模型帧时不提交半条文字，也不在此重派已计量调用。
      } finally {
        const valid = current();
        this.settleActor(room, turn, valid ? result : undefined, !valid);
        if (permit && this.permits.get(id) === permit && !controller.signal.aborted) {
          const next = room.read(), tail = room.latest();
          if (permit.expired) permit.state = "expired";
          else if (!valid || !result || !tail || anchor(tail) !== anchor(turn) || tail.status !== "completed") {
            if (permit.active) permit.state = dispatched ? "unconfirmed" : "cancelled";
          } else if (permit.calls >= permit.maxCalls) permit.state = "completed";
          else {
            try {
              permit.check(this.mobilePrice(id));
              if (!this.authorized(room,permit.scope) || !this.sameAudience(next,tail)) throw runChanged();
              next.mobile = permit.scope;
              next.ready = true;
              this.changed(room,next);
            } catch { if (permit.active) permit.state = "cancelled"; }
          }
          if (!permit.active) {
            this.permits.delete(id);
            if (next.mobileRun?.runId === permit.runId) {
              next.mobileRun = permit.checkpoint(turn);
              next.ready = false;
              room.save(next);
            }
          }
        }
      }
    });
    this.jobs.add(job);
    void job.then(() => this.failures.delete(id), error => this.scheduleFailure(id, error)).finally(() => {
      this.jobs.delete(job);
      this.running.delete(id);
      this.deps.idle(roleId);
      this.publish(id);
      if (!this.timers.has(id)) this.wake(id);
    });
    this.deliver(room);
    this.publish(id);
  }
  /** 只为下一棒生成外观副本。原席位和旧棒由原来的提交、撤回与补偿路径管理。 */
  private nextAppearance(room: RoomStore, state: State, seat: RoomSeat): RoomSeat {
    const ledger = state.ledger;
    if (state.channel === "phone" || ledger?.timeAndScene.clockMode !== "realtime" ||
        state.premise || ledger.timeAndScene.storyTime || seat.outfitLocked ||
        seat.inheritedOutfitId !== undefined && seat.inheritedOutfitId !== seat.outfitId ||
        seat.attire && (seat.attire.state !== "intact" || seat.attire.baseOutfitId || seat.attire.effectiveClothing ||
          seat.attire.hairAndBodyDelta || seat.attire.occlusionNote) ||
        ledger.positions.some(p => p.name === "role:"+seat.roleId && p.appearanceDelta) ||
        ledger.userLocked.windowRules.some(rule => /穿|衣|换装|外观|服饰|着装/u.test(rule))) return seat;
    const appearance = this.deps.dailyAppearance?.(seat.roleId);
    if (!appearance || appearance.outfitId === seat.outfitId) return seat;
    // 老席位没有继承标记。历史中出现过席内换装时保守保留原样。
    if (seat.inheritedOutfitId === undefined && room.db.prepare(`SELECT 1 FROM group_turns
      WHERE json_extract(data,'$.speakerRoleId')=? AND json_extract(data,'$.status')='completed'
        AND NOT coalesce(json_extract(data,'$.deleted'),0) AND json_extract(data,'$.preSeat.outfitId')
        IS NOT json_extract(data,'$.seatSnapshot.outfitId') LIMIT 1`).get(seat.roleId)) return seat;
    return { ...seat, ...appearance, inheritedOutfitId: appearance.outfitId };
  }

  private startTurn(id: string, continuation?: RoomTaskAnchor) {
    if (this.closed || this.running.has(id) || this.deciding.has(id))
      return;
    const room = this.get(id), state = room.read();
    if (!state.ready && !continuation)
      return;
    if ([...this.typing.get(id)?.values() ?? []].some(until => until > Date.now())) {
      this.later(id, 200);
      return;
    }
    this.warmController?.abort();
    const last = room.latest();
    const redo = last && state.redo === last.turnId ? last : null;
    if (continuation && (state.mobile || last?.mobile)) return;
    if (continuation && (last?.turnId !== continuation.turnId || last.revision !== continuation.revision ||
        last.status !== "generating" || last.sealed || last.deleted || last.speakerRoleId !== continuation.roleId)) return;
    if (!continuation && !redo && last && (last.status === "generating" ||
        (!last.deleted && last.status === "completed" && state.presented !== anchor(last) &&
          !(state.mobile && this.permits.get(id)?.matches(state.mobile))))) return;
    if (state.mobile !== undefined || redo?.mobile) return this.startMobileTurn(room, state, last, redo);
    const nominated = continuation?.roleId ?? redo?.speakerRoleId ?? state.pending;
    const eligibility = () => {
      const channel = redo || continuation ? last?.channel ?? "scene" : nextChannel(state);
      const present = audienceSeats(state, channel, id => this.deps.exists(id));
      const seats = present.filter(seat => this.deps.available(seat.roleId));
      const audience = seats.map(seat => seat.roleId);
      const window = buildReplyWindow(room.recent(undefined, ROOM_INTERACTION_WINDOW * 2, true), audience, state.audienceEpoch, channel);
      const previous = latestShared(window);
      const active = !nominated && state.activePlayerTurnId ? room.find(state.activePlayerTurnId) : undefined;
      const player = active?.kind === "user" && active.status === "completed" && !active.deleted && !active.mobile && active.audienceSnapshot?.playerWitnessed !== false &&
        (active.channel ?? "scene") === channel && sharedWith(active.witnesses, audience) &&
        active.revision === (state.activePlayerRevision ?? 1) ? active : undefined;
      const address = player && playerAddress(player.content, player.before?.cast ?? []);
      const count = seats.filter(s => !address?.silent.has(s.roleId) && this.deps.canSpeak(s.roleId)).length;
      const budget = state.exchange ??= { ...newExchange(address?.ordered ? address.targets.length : count, address?.ordered),
        actorUsed: state.used };
      const returning = nominated ? undefined : returnSpeaker(state,window,player);
      const selection = speakerEligibility(state, previous, player, nominated, seats,
        roleId => !!continuation || this.deps.canSpeak(roleId), (source, roleId) => room.tookCall(source, roleId), returning);
      const eligible = selection.candidates.map(seat => seat.roleId);
      // 预点名接管后允许当前话题收尾。若已用旁白落幕，不再由旧轮次主动开新话头。
      const remaining = budget.endedBy === "takeover" && budget.cueUsed ? 0 :
        returning ? 1 : budget.actorLimit - budget.actorUsed;
      const key = JSON.stringify([last && anchor(last), window.windowKey, state.audienceEpoch, audience, eligible, remaining, state.used, state.channel, state.advance,
        room.info.directorResourceId, room.info.directorModelName]);
      const cueOnly = !nominated && !eligible.length && seats.length > 0 && channel === "scene" &&
        budget.endedBy === "takeover" && budget.actorUsed > 0 && !budget.cueUsed && remaining > 0 &&
        previous?.kind === "role" && (!address || address.kind === "open");
      return { ...selection, seats, audience, eligible, remaining, key, window, previous, player, returning, budget, cueOnly };
    };
    const { seats, audience, candidates, eligible, requested, manual, remaining, key, window, previous, player, returning, budget, address, cueOnly } = eligibility();
    if ((!candidates.length && !cueOnly) || (!manual && remaining <= 0)) {
      state.ready = false;
      delete state.planned;
      state.waitReason = nominated ? "ROLE_UNAVAILABLE" : "PLAYER";
      budget.endedBy = remaining <= 0 ? "limit" : "player";
      room.db.transaction(() => {
        if (state.pending && !continuation && !redo) {
          state.pending = null;
          delete state.pendingChannel;
        }
        if (redo) {
          redo.status = "interrupted";
          refundBeat(state,redo);
          state.redo = null;
          room.update(redo);
        }
        this.changed(room, state);
      })();
      this.publish(id);
      return;
    }
    const controller = new AbortController();
    this.deciding.set(id, controller);
    const job = (async () => {
      const stale = () => {
        if (controller.signal.aborted || this.closed || room.read().version !== state.version) return true;
        const latest = room.latest();
        return latest?.turnId !== last?.turnId || latest?.revision !== last?.revision || latest?.status !== last?.status ||
          latest?.deleted !== last?.deleted || latest?.sealed !== last?.sealed || eligibility().key !== key;
      };
      const planned = !requested && state.planned?.key === key && state.planned.version === state.version
        ? state.planned.direction : undefined;
      const ranked = planned || requested ? [] : rankSpeakers(eligible, audience, window,
        room.interactions.openFor(audience, last?.seq ?? 0, window), room.interactions.activity(eligible));
      const directedOpening = state.advance?.kind === "opening" && !state.used && state.premise && ranked.length > 1;
      const quick = planned || directedOpening || cueOnly || (!requested && !previous && window.rawTail.length && ranked.length > 1) ? undefined : fastDecision(requested, player, ranked, window, state.used);
      let direction: DirectorDecision | undefined = returning && previous ? { kind: "speak", roleId: returning,
        beatFunction: "return", replyToTurnId: previous.turnId, replyToRevision: previous.revision,
        addressedTo: [previous.speakerRoleId!] } : planned ?? quick;
      if (!direction || planned) {
        const directorWindow = discloseReplyWindow(window, t => publicTurn(t, audience, state.audienceEpoch ?? 0));
        const shared = directorWindow.sharedTail;
        const story = roomStoryBeat(state, shared);
        const environment = story.channel === "scene" ? roomEnvironment(room, state, audience, this.deps) : undefined;
        if (environment && (shared.length || environment.anchor.zoneLabel !== "现场" || environment.anchor.sourceRefs.length))
          story.environment = publicEnvironment(environment.anchor);
        if (budget.cueUsed) story.narrated = true;
        direction ??= localDecision(ranked, previous?.kind === "role" && state.used > 0 && !story.invitePeer);
        try {
          const { directorResourceId, directorModelName } = room.info;
          // 旧版删除资源后外键可能只清空编号。残留的显式选择不能悄悄切为自动。
          if ((directorResourceId !== null || directorModelName !== null) && (!directorResourceId || !directorModelName))
            throw new AppError(409, "ROOM_DIRECTOR_UNAVAILABLE", "原导演服务已失效，请更换或解除绑定");
          const binding = directorResourceId && directorModelName ? { resourceId: directorResourceId, modelName: directorModelName } : null;
          if (planned) {
            if (binding) this.deps.validateDirector(binding);
          } else {
            const latest = shared.at(-1);
            if (latest && latest.turnId === previous?.turnId) {
              const start = shared.slice(-ROOM_INTERACTION_WINDOW - 2)[0]!.seq;
              story.recollections = roomRecollections(latest, start,
                (before, terms) => room.earlierSharedLines(before, audience, terms), { recent: shared });
            }
            const profiles = directorSeats(seats,shared,room.pulses(audience),roleId => room.position(roleId) ?? {},this.deps.authorPosition);
            const decision = await this.deps.direct(binding, ranked, profiles, directorWindow, remaining, controller.signal, story, () => {
              if (stale() || environment && roomEnvironment(room, room.read(), audience, this.deps).anchor.anchorHash !== environment.anchor.anchorHash)
                throw conflict("导演接话依据已变化");
            });
            // 一次自由推进只由旁白引入一处变化。若导演再次试图跳过过程，停在人物已经接住的地方。
            if (decision?.kind === "yield" && story.openInvitation && !state.used && ranked[0] &&
                player && latest?.turnId === player.turnId && latest.turnId === previous?.turnId) {
              // 玩家刚向大家发了邀请。由有资格接话的第一位表态，不能把这次机会当作同意。
              direction = { kind: "speak", roleId: ranked[0].roleId, addressedTo: ["player"], replyToTurnId: player.turnId };
            } else if (decision?.kind === "public_cue" && story.narrated) direction = { kind: "yield" };
            else if (decision && (decision.kind !== "speak" || eligible.includes(decision.roleId)) &&
                !(decision.kind === "public_cue" && (state.channel === "phone" || previous?.kind === "narrator")) &&
                !(decision.kind === "yield" && state.advance && state.used === 0 && previous?.kind !== "user")) direction = decision;
          }
        }
        catch (error) {
          if (stale()) return;
          if (error instanceof AppError && error.code === "ROOM_DIRECTOR_UNAVAILABLE") {
            state.ready = false;
            delete state.planned;
            state.waitReason = error.code;
            this.changed(room, state);
            this.publish(id);
            return;
          }
          console.warn("ROOM_DIRECTOR_FALLBACK", id);
        }
      }
      if (stale()) return;
      if (!quick && !planned) {
        state.planned = { key, version: state.version, direction };
        room.save(state);
      }
      if ([...this.typing.get(id)?.values() ?? []].some(until => until > Date.now())) {
        this.later(id, 200);
        return;
      }
      if (direction.kind === "yield") {
        budget.endedBy = "yield";
        delete state.planned;
        state.ready = false;
        state.waitReason = "PLAYER";
        this.changed(room, state);
        this.publish(id);
        return;
      }
      const selected = direction.kind === "speak" ? direction.roleId : null;
      let seat = (continuation ? last?.seatSnapshot : undefined) ?? redo?.preSeat ?? redo?.seatSnapshot ??
        (selected ? candidates.find(candidate => candidate.roleId === selected) : candidates[0] ?? (cueOnly ? seats[0] : undefined));
      if (!seat || (selected && seat.roleId !== selected)) throw conflict("发言候选已失效");
      const cue = direction.kind === "public_cue" ? direction.text : null;
      const foreground = !continuation && !redo && requested === seat.roleId;
      if (!cue && foreground && !this.isRunning(seat.roleId) && this.deps.available(seat.roleId)) {
        const waiting = this.deps.prepareForeground?.(seat.roleId);
        if (waiting) {
          await waiting;
          // 等待期间可能已换棒、停机、开始输入，或者直聊已领取同一角色。
          if (stale()) return;
          if ([...this.typing.get(id)?.values() ?? []].some(until => until > Date.now())) {
            this.later(id, 200);
            return;
          }
        }
      }
      if (!cue && (!this.deps.available(seat.roleId) || this.isRunning(seat.roleId) || this.deps.busy(seat.roleId, foreground))) {
        if (state.waitReason !== "ROLE_BUSY") {
          state.waitReason = "ROLE_BUSY";
          if (state.planned) state.planned.version = state.version + 1;
          this.changed(room, state);
          this.publish(id);
        }
        this.later(id, 500);
        return;
      }
      delete state.planned;
      if (!continuation && !redo && state.pendingChannel) state.channel = state.pendingChannel;
      if (!cue && !continuation && !redo && !state.redo && !this.pendingTasks.has(id))
        seat = this.nextAppearance(room,state,seat);
      const turn = continuation ? last! : redo ?? this.makeTurn(state, cue ? "narrator" : "role", manual ? "nomination" : "director", cue ? undefined : seat);
      room.db.transaction(() => {
        // 工程或计划续行仍是原来这一棒，不挤占点名、不增加自动交棒次数。
        if (continuation) {
          state.waitReason = null;
          this.changed(room, state);
          return;
        }
        if (!redo) {
          turn.replyToTurnId = previous?.turnId ?? null;
          turn.before = sceneBefore(room, state, turn);
          if (direction.kind === "speak") {
            // 接话只能引用本人见证的公开内容。点名或导演省略对象时自然接上一位。
            const canReply = (t: RoomTurn) => sharedWith(t.witnesses, turn.witnesses) && t.speakerRoleId !== seat.roleId;
            const replyId = direction.replyToTurnId ?? ranked.find(item => item.roleId === seat.roleId)?.replyToTurnId;
            const candidate = player && player.turnId === replyId ? player : replyId && window.byTurnId.get(replyId);
            const source = candidate && canReply(candidate) &&
              (direction.replyToRevision === undefined || direction.replyToRevision === candidate.revision) ? candidate : undefined;
            // 刚回场时不把离场前的旧问题自动当成当前提问，也不让演员把本人上一棒当成提问者。
            const target = source ?? (previous && canReply(previous) ? previous : undefined);
            turn.replyToTurnId = target?.turnId ?? null;
            if (target) turn.replyToRevision = target.revision;
            if (direction.beatFunction && (direction.beatFunction !== "return" || returning))
              turn.beatFunction = direction.beatFunction;
            turn.beatIntent = direction.replyToTurnId && !source ? "" : direction.beatIntent ?? "";
            const fallback = target?.kind === "user" ? "player" : target?.speakerRoleId;
            const validRecipient = (id: string) => id === "player" || (id !== seat.roleId && turn.witnesses.includes(id));
            const recipients = [...new Set(direction.addressedTo)].filter(validRecipient);
            turn.explicitHandoff = false;
            // [] 是明确面向全场。缺省或全部非法时，优先回到仍在场的原说话人。
            turn.inferredAudience = !recipients.length && direction.addressedTo?.length !== 0 && !!fallback && validRecipient(fallback);
            turn.addressedTo = turn.inferredAudience && fallback ? [fallback] : recipients;
          }
        }
        if (redo) {
          state.redo = null;
        }
        else {
          this.seal(room);
          if (cue)
            this.finish(turn, cue);
          spendBeat(state,turn,manual ? "manual" : cue ? "cue" : returning ? "return" : "actor",
            !!address?.ordered,address?.kind === "direct" || address?.kind === "exclusive");
          room.insert(turn);
          delete state.departedSinceTurn;
          if (cue) this.projectInteractions(room, turn);
        }
        state.pending = null;
        delete state.pendingChannel;
        state.ready = false;
        state.waitReason = null;
        this.changed(room, state);
      })();
      this.deliver(room);
      if (cue) {
        this.publish(id);
        return;
      }
      this.deciding.delete(id);
      const slot = { roleId: seat.roleId, controller, suspended: false };
      this.running.set(id, slot);
      this.pendingTasks.delete(id);
      let result: RoomActorResult | undefined;
      this.publish(id);
      try {
        const audienceCurrent = () => this.currentAudience(room.read(), turn);
        const environment = turn.channel === "phone" ? undefined : roomEnvironment(room, state, turn.witnesses, this.deps, turn);
        if (environment?.usage) turn.environmentUsage = environment.usage;
        const context = projectRoomContext(room, turn, seat, ROOM_STAGE_HISTORY_LIMIT, audienceCurrent, !!continuation);
        const checkDisclosure = (text?: string) => {
          context.check(text);
          if (environment?.anchor.sharedBookRevision && state.sharedWorldbook &&
              !this.deps.worldbookCurrent(state.sharedWorldbook)) throw conflict("共享地点已变化，请重试");
        };
        checkDisclosure();
        const { history } = context;
        // 摘要前的接续原话单独读取，绝不扩大历史或阶段证据窗口。
        const replySource = turn.replyToTurnId && !history.some(t => t.turnId === turn.replyToTurnId)
          ? window.byTurnId.get(turn.replyToTurnId) ?? (player?.turnId === turn.replyToTurnId ? player : undefined) : undefined;
        // 手机棒不复制现场账本。私下回忆仍受故事时钟限制，未见证现场时不向该席告知时刻。
        const timeline = turn.before?.ledger?.timeAndScene ?? state.ledger?.timeAndScene;
        const knowsTime = !!turn.before?.ledger || state.sceneScope?.witnesses.includes(seat.roleId);
        const input: RoomActorInput = { roomId: id, name: room.info.name, turn: context.actorTurn, seat: context.seat, history, signal: controller.signal,
          constraints: context.constraints, checkDisclosure, canUsePlan: context.canUsePlan,
          ...(timeline?.clockMode === "story" && { privateStoryTime: knowsTime ? timeline.storyTime : "" }),
          premise: state.premise ?? "", sharedWorldbook: state.sharedWorldbook ?? null,
          ...(environment && { environment: publicEnvironment(environment.anchor), sharedPlace: environment.activation }),
          privateAudienceCurrent: audienceCurrent,
          readEarlier: (before, terms) => room.earlierSharedLines(before, turn.witnesses, terms),
          hasEarlierSpeech: () => history.length === ROOM_STAGE_HISTORY_LIMIT &&
            room.hasEarlierSpeech(seat.roleId, turn.witnesses, history[0]!.seq),
          readProposals: sequences => room.proposalTurns(seat.roleId, turn.seq, turn.witnesses, sequences).map(context.project),
          stagePolicy: room.stagePolicy(),
          publication: { publish: unit => this.publishSegment(room, turn, controller.signal, unit, context) },
          ...(replySource?.witnesses.includes(seat.roleId) && { replySource: context.project(replySource) }),
          ...(state.activePlayerTurnId ? { activePlayerTurnId: state.activePlayerTurnId } : {}),
          ...(continuation ? { pendingTask: continuation } : {}),
          releaseSlot: () => {
            if (controller.signal.aborted) return;
            slot.suspended = true;
            const st = room.read();
            st.waitReason = "TOOL_BACKGROUND";
            this.changed(room, st);
            this.publish(id);
            this.deps.idle(seat.roleId);
          },
          reclaimSlot: async () => {
            while (this.isRunning(seat.roleId) || this.deps.busy(seat.roleId))
              await delay(100, undefined, { signal: controller.signal });
            controller.signal.throwIfAborted();
            slot.suspended = false;
            const st = room.read();
            st.waitReason = null;
            this.changed(room, st);
            this.publish(id);
          } };
        if (!continuation) {
          // 阶段复核等待期间准备本地索引。首棒从不等待摘要模型，也不启动第二位演员。
          const enriched = this.deps.enrich(input);
          try {
            const coverage = room.summaryFor(seat.roleId,turn.witnesses,turn.audienceSnapshot?.audienceEpoch ?? 0);
            if (coverage.through && coverage.through < turn.seq) input.coverage = coverage;
            const through = deliverableRoomSummary(input)?.through ?? 0;
            input.continuity = continuityContext(room,turn,through,history[0]?.seq ?? turn.seq,context.canUsePlan);
          } finally { await enriched; }
        }
        controller.signal.throwIfAborted();
        checkDisclosure();
        const reply = await this.deps.actor(input);
        checkDisclosure(reply.text);
        if (!controller.signal.aborted && this.deps.available(seat.roleId))
          result = { ...reply, seat: input.seat };
      } catch (error) {
        if (!controller.signal.aborted) console.warn("ROOM_ACTOR_FAILED", error instanceof Error ? error.name : "MODEL_ERROR",
          error instanceof Error && "code" in error ? error.code : null);
      } finally {
        this.settleActor(room, turn, result, controller.signal.aborted);
        this.running.delete(id);
        // 只在本次角色发言正常完成时判断。翻看旧消息、开关展示或重启恢复均不触发。
        if (result && !result.pendingTask && !controller.signal.aborted) this.automaticImage(room, turn);
        this.deps.idle(seat.roleId);
        this.publish(id);
      }
    })();
    // 生成开始后点名只更新下一棒，不能取消当前演员。
    if (this.running.has(id))
      this.deciding.delete(id);
    this.jobs.add(job);
    void job.then(() => this.failures.delete(id), error => {
      if (this.running.get(id)?.controller === controller) this.running.delete(id);
      if (!controller.signal.aborted) this.scheduleFailure(id, error);
    }).finally(() => {
      if (this.deciding.get(id) === controller)
        this.deciding.delete(id);
      this.jobs.delete(job);
      if (!this.timers.has(id))
        this.wake(id);
    });
  }
  private automaticImage(room: RoomStore, expected: RoomTurn) {
    try {
      const turn = room.latest();
      if (this.closed || !turn || turn.channel === "phone" || turn.audienceSnapshot?.playerWitnessed === false || anchor(turn) !== anchor(expected) || turn.scene || turn.status !== "completed") return;
      const option = this.deps.scenes.automatic(turn, room.read().lastAutomaticImageAt, this.deps.now());
      if (option) void this.startImage(room.info.roomId, turn.turnId, turn.revision, option.layer, option.config)
        .catch(() => {}); // 受理后失败由房间任务状态展示，不自动重试。
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SCENE_IMAGE_NOT_CONFIGURED") return;
      console.warn("ROOM_AUTO_IMAGE_UNAVAILABLE", error instanceof Error ? error.name : "CONFIG_ERROR");
    }
  }
  /** 失败棒没有可以确认的末段。释放预约及其渠道，等玩家选择重演、继续或重新点名。 */
  private stopUnfinishedTurn(room: RoomStore, state: State, turn: RoomTurn, interrupted: boolean) {
    room.clearEffects(turn);
    turn.status = interrupted || turn.segments.length ? "interrupted" : "failed";
    state.ready = false;
    state.pending = null;
    delete state.pendingChannel;
    state.waitReason = turn.status === "interrupted" ? "INTERRUPTED" : "ACTOR_FAILED";
    refundBeat(state,turn);
    if (state.exchange) state.exchange.endedBy = "interrupted";
  }
  /** 离场只取已经验真的本人动作。收尾、玩家插话和重启恢复共用同一分区变更。 */
  private applyDeparture(room: RoomStore, state: State, turn: RoomTurn) {
    if (turn.mobile || !turn.speakerRoleId || !this.currentAudience(state, turn)) return;
    const visible = projectPublishedObservation(turn, turn.status === "interrupted" ? room.published(turn) : [], room.info.roomId);
    const departure = visible && departedZone(visible);
    if (!departure) return;
    const previous = state.spatialState ?? initialSpace(state);
    const next = moveMembers(previous, { members: [turn.speakerRoleId], destination: { name: departure.name } }, randomUUID());
    if (!next) return;
    turn.priorSpace = previous;
    const seat = state.seats.find(s => s.roleId === turn.speakerRoleId);
    if (seat) leaveScene(state, seat, turn, this.deps.now());
    state.spatialState = next;
    room.audienceChanged(state, "move", [turn.speakerRoleId], anchor(turn));
  }
  /** 正常结算和跨库重启共用提交点。每次重读房间的稳定前缀，绝不以领取时的空棒覆盖它。 */
  private settleActor(room: RoomStore, expected: RoomTurn, result: RoomActorResult | undefined, interrupted: boolean) {
    const pending = room.db.transaction(() => {
      const turn = room.latest();
      if (!turn || anchor(turn) !== anchor(expected) || turn.deleted || turn.sealed || turn.status !== "generating") return;
      const state = room.read();
      state.ready = false;
      if (result && !turn.mobile && (turn.channel !== "phone" && turn.witnesses.some(id => departedAfter(state, turn, id)) ||
          turn.disclosureProof && (!this.currentAudience(state, turn) ||
          roomSourceHash(disclosureProof(room, turn)) !== roomSourceHash(turn.disclosureProof)))) {
        result = undefined;
        interrupted = true;
      }
      // 尾段也可能一次包含离场和新地点对白。仅接纳离场前缀，放弃剩余文本及其演出、场记和履约结果。
      if (!turn.mobile && result?.tail?.length) {
        const segments = [...turn.segments, ...result.tail.map(roomSegment)];
        const crossing = departedZone({ ...turn, segments });
        if (crossing && crossing.ordinal + 1 < segments.length) {
          for (const unit of result.tail) {
            if (unit.ordinal > crossing.ordinal) break;
            this.appendUnit(room, turn, unit);
          }
          result = undefined;
          interrupted = true;
        }
      }
      let signals: ReturnType<typeof roomInteractionSignals> | undefined;
      if (result?.pendingTask) {
        if (result.seat) turn.seatSnapshot = result.seat;
        state.waitReason = "TOOL_BACKGROUND";
      } else if (result && turn.mobile) {
        this.finish(turn, result.text);
        const peer = directPeerRequest({ ...turn, witnesses: turn.mobileWitnesses ?? [] });
        turn.explicitHandoff = !!peer;
        if (peer) {
          turn.addressedTo = [peer];
          turn.inferredAudience = false;
        }
        state.sceneScope = { witnesses: state.sceneScope?.witnesses ?? [], paused: true };
        state.waitReason = null;
      } else if (result) {
        this.commitActor(room, turn, result);
        reconcileCarry(turn);
        if (expected.environmentUsage && !turn.environmentUsage) turn.environmentUsage = expected.environmentUsage;
        if (turn.channel !== "phone" && turn.environmentUsage) {
          const usedAssociation = !!(turn.environmentUsage.associationUsed || result.associationUsed);
          turn.environmentUsage.associationUsed = usedAssociation;
          const previousPlace = turn.before?.ledger?.timeAndScene.location || turn.before?.background?.location || "";
          const arrivedPlace = turn.afterLedger?.timeAndScene.location ||
            turn.segments.slice().reverse().find(s => s.background)?.background?.location || "";
          if (!turn.environmentUsage.activatedEntryId && arrivedPlace && arrivedPlace !== previousPlace) {
            const settled = roomEnvironment(room, state, turn.witnesses, this.deps, turn, {
              recompute: true, associationUsed: usedAssociation,
            });
            if (settled.usage) {
              turn.environmentUsage = {
                ...settled.usage,
                associationUsed: usedAssociation || !!settled.usage.associationUsed,
              };
            }
          }
        }
        const peer = directPeerRequest(turn);
        if (peer && !turn.addressedTo?.includes(peer)) {
          turn.proposedAudience = turn.addressedTo ?? [];
          turn.inferredAudience = false;
          turn.addressedTo = [peer];
        }
        signals = roomInteractionSignals(turn);
        turn.explicitHandoff = signals.requests.some(r => r.kind === "handoff");
        const member = state.seats.find(s => s.roleId === turn.speakerRoleId);
        const saved = turn.seatSnapshot;
        if (saved?.privateScene && !saved.privateScene.source && saved.privateScene.audienceEpoch !== undefined) {
          saved.privateScene.source = { turnId: turn.turnId, revision: turn.revision, ordinal: 0, sourceHash: observationHash(turn) };
          saved.privateScene.witnessIds = [...turn.witnesses];
          saved.privateScene.audienceEpoch = turn.audienceSnapshot?.audienceEpoch ?? 0;
        } else if (saved && member?.privateScene && !saved.privateScene?.source) {
          saved.privateScene = member.privateScene;
        }
        if (member && saved) Object.assign(member, { ...saved, present: member.present });
        if (turn.channel === "phone") {
          state.sceneScope = { witnesses: state.sceneScope?.witnesses ?? [], paused: true };
        } else {
          if (turn.afterLedger) state.ledger = turn.afterLedger;
          else if (turn.previousScene) delete state.ledger;
          state.sceneScope = { witnesses: turn.witnesses, paused: false };
          state.background = turn.segments.slice().reverse().find(s => s.background)?.background ?? turn.before?.background ?? null;
        }
        state.waitReason = null;
      } else {
        this.stopUnfinishedTurn(room, state, turn, interrupted);
      }
      if (!result?.pendingTask) this.applyDeparture(room, state, turn);
      room.update(turn);
      if (turn.mobile) publishMobileTurn(room, turn);
      if (!turn.mobile && (signals || !result)) this.projectInteractions(room, turn, signals);
      this.changed(room, state);
      return result?.pendingTask;
    })();
    if (pending) this.pendingTasks.set(room.info.roomId, pending);
    else if (result && !interrupted) {
      const settled = room.latest();
      if (settled && anchor(settled) === anchor(expected)) this.queueSummary(room,settled);
    }
  }
  recover() {
    for (const info of this.list()) this.restore(info.roomId);
  }
  retry(id: string) {
    if (this.unavailable.has(id)) this.restore(id);
    return this.view(id);
  }
  private restore(id: string) {
    this.unavailable.delete(id);
    try {
      const room = this.get(id), info = room.info, last = room.latest();
      room.db.transaction(() => {
        if (room.abandonImages(this.deps.now().toISOString())) this.mediaChanged(room);
        // V2 仅记录重演意图，等到领取时才换版。升级后首次恢复时先让旧引用失效。
        const state = room.read();
        if (state.mobileRun && ["authorized", "running"].includes(state.mobileRun.state)) {
          state.mobileRun.state = "cancelled";
          room.save(state);
        }
        // 重启不恢复旧手机许可。即使断电时还在等角色、重演或生成，也不接管任何桌面任务。
        if ((last?.mobile && last.status === "generating") ||
            ((state.mobile || last?.mobile) && (state.ready || state.pending || state.redo))) {
          this.stopMobile(room, state, last, "INTERRUPTED");
          return;
        }
        if (last && state.redo === last.turnId && last.status !== "generating" && !last.deleted && !last.sealed) {
          room.enqueue(last);
          room.invalidate(last, this.deps.now().toISOString());
          resetRevision(state, last);
          last.revision++;
          last.status = "generating";
          state.ready = true;
          room.update(last);
          this.changed(room, state);
        }
      })();
      if (last?.status === "generating" && !last.mobile && room.read().redo !== last.turnId) {
        const saved = this.deps.recovered(last, info.roomId);
        this.settleActor(room, last, saved ?? undefined, !saved);
      }
      this.deliver(room);
      const task = this.pendingTasks.get(info.roomId);
      if (task) this.deps.idle(task.roleId);
      else this.wake(info.roomId);
    } catch (error) {
      this.pendingTasks.delete(id);
      clearTimeout(this.deliveryRetries.get(id));
      this.deliveryRetries.delete(id);
      this.stores.get(id)?.db.close();
      this.stores.delete(id);
      const fault = error instanceof AppError && error.code.startsWith("ROOM_") ? error
        : new AppError(503, "ROOM_STORAGE_DAMAGED", "房间数据无法读取，请检查文件后重试");
      this.unavailable.set(id, fault);
      console.warn("ROOM_RECOVERY_FAILED", id, fault.code);
    }
  }
  async close() {
    this.closed = true;
    for (const permit of this.permits.values()) permit.state = "cancelled";
    this.permits.clear();
    this.warmController?.abort();
    for (const timer of this.warming.values()) clearTimeout(timer);
    this.warming.clear();
    this.releaseActivity?.();
    const stageClosed = this.deps.stageEvidence?.close();
    for(const timer of this.deliveryRetries.values())clearTimeout(timer);
    for (const timer of this.timers.values())
      clearTimeout(timer);
    for (const c of this.deciding.values())
      c.abort();
    for (const job of this.running.values())
      job.controller.abort();
    for (const image of this.images.values())
      image.controller.abort();
    await Promise.allSettled([stageClosed, ...this.jobs, ...[...this.images.values()].map(i => i.promise)]);
    for (const room of this.stores.values())
      room.db.close();
  }
}
