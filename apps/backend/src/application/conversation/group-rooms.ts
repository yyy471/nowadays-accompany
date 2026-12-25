import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from "node:events";
import { AppError } from "../../domain/errors.js";
import { storeRoomScene, type RoomSceneGenerator } from "../media/room-scenes.js";
import type { SceneImageConfigSnapshot, SceneImageLayerMode } from "../../domain/scene-image.js";
import { resolveSpritePerformance } from "../../domain/appearance.js";
import { segmentMessage } from "../../domain/message-segments.js";
import { segmentDirectives } from "../../domain/segment-performance.js";
import { assertPublishedEnd } from "../../domain/execution-output.js";
import { roomSegment } from "./room-publication.js";
import {
  isRoomSummaryHiddenByWitness,
  ROOM_STAGE_HISTORY_LIMIT,
  type RoomActorInput,
  type RoomActorResult,
} from "./room-actor.js";
import { playerAddress } from "./room-address.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { localDecision, rankSpeakers, type SpeakerCandidate } from "../../domain/room-speaker.js";
import { roomInteractionSignals } from "./room-interactions.js";
import { fastDecision, speakerEligibility } from "./room-speaker-funnel.js";
import { startsLaterScene } from "./dialogue-continuity.js";
import { preparePublicRoomScene } from "./room-ledger.js";
import type { RoomTaskAnchor } from "./task-lifecycle.js";
import type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";

export type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";

import type { RoomState as State, DirectorDecision, DirectorBinding, RoomImageAnchor, RoomIndex, RoomPresentationProgress, RoomPublishedSegment } from "../../domain/room-turn.js";
export type { DirectorDecision, DirectorBinding, RoomIndex } from "../../domain/room-turn.js";
import { RoomDirectory, RoomStore } from "../../storage/conversation/room-store.js";
import type { StageEvidencePolicy } from "../../domain/stage-evidence-scope.js";
import type { RoomStageEvidenceService } from "./room-stage-evidence-service.js";

interface RoomDeps {
  stageEvidence?: RoomStageEvidenceService;
  now(): Date;
  index: Database.Database;
  root: string;
  scenes: RoomSceneGenerator;
  seat(id: string): RoomSeat;
  available(id: string): boolean;
  canSpeak(id: string): boolean;
  observeActivity?(listener: (roleId: string) => void): () => void;
  exists(id: string): boolean;
  busy(id: string, foreground?: boolean): boolean;
  prepareForeground?(id: string): Promise<void> | void;
  idle(id: string): void;
  enrich(input: RoomActorInput): Promise<void>;
  actor(input: RoomActorInput): Promise<RoomActorResult>;
  recovered(turn: RoomTurn, roomId: string): RoomActorResult | null;
  taskReady(anchor: RoomTaskAnchor): "ready" | "waiting" | "closed";
  taskInvalidated(anchor: RoomTaskAnchor): void;
  validateDirector(binding: DirectorBinding): void;
  direct(binding: DirectorBinding | null, candidates: SpeakerCandidate[], present: RoomSeat[], history: RoomTurn[], remaining: number, signal: AbortSignal): Promise<DirectorDecision | null>;
  remember(roleId: string, room: RoomIndex, turn: RoomTurn): void;
  invalidateMirror?(roleId: string, roomId: string, seq: number, revision: number): void;
}
const conflict = (message: string) => new AppError(409, "ROOM_STATE_CHANGED", message);
const anchor = (turn: RoomTurn) => turn.turnId + "/" + turn.revision;
function sceneBefore(state:State,present:string[]):RoomSceneState {
  return {
    background: state.background ?? null, present,
    cast: state.seats.filter(s => present.includes(s.roleId)).map(({roleId, name}) => ({roleId, name})),
    ...(state.ledger && { ledger: state.ledger }), ...(state.boundary && { boundary: state.boundary }),
  };
}

function restoreScene(state: State, before: RoomSceneState | undefined) {
  state.background = before?.background ?? null;
  if (before?.ledger) state.ledger = before.ledger;
  else delete state.ledger;
  if (before?.boundary) state.boundary = before.boundary;
  else delete state.boundary;
}

function resetRevision(state: State, turn: RoomTurn) {
  const member = state.seats.find(s => s.roleId === turn.speakerRoleId);
  if (turn.preSeat) {
    if (member) state.seats[state.seats.indexOf(member)] = { ...turn.preSeat, present: member.present };
    turn.seatSnapshot = { ...turn.preSeat };
    turn.assetId = turn.preSeat.assetId;
  }
  restoreScene(state, turn.before);
  delete turn.afterLedger;
  turn.scene = null;
  turn.content = "";
  turn.segments = [];
  turn.deliveryPending = false;
}
export class GroupRooms {
  private readonly stores = new Map<string, RoomStore>();
  // 仅作调度提示。重启时由未完成发言与角色库内的原执行共同恢复。
  private readonly pendingTasks = new Map<string, RoomTaskAnchor>();
  private readonly events = new EventEmitter();
  private readonly running = new Map<string, {
    roleId: string;
    controller: AbortController;
    suspended: boolean;
  }>();
  stopRole(roleId: string) {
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
    if (!turn || turn.turnId !== turnId || turn.revision !== revision)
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
    if (this.closed || !turn || turn.turnId !== turnId || turn.revision !== revision || turn.deleted || turn.status !== "completed")
      throw conflict("发言已更新");
    const { anchor: target, generate } = this.deps.scenes.prepare(id, turn, layer, automatic);
    if (turn.scene?.layer === layer && turn.scene.inputHash === target.inputHash) return Promise.resolve();
    const key = JSON.stringify(target);
    const active = this.images.get(key);
    if (active) return active.promise;
    const jobId = randomUUID(), controller = new AbortController();
    const now = () => this.deps.now().toISOString();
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
        controller.signal.throwIfAborted();
        const image = await generate(controller.signal);
        room.db.transaction(() => {
          const source = room.find(target.turnId);
          if (this.closed || controller.signal.aborted || !source || source.deleted || source.revision !== target.revision ||
              source.status !== "completed" || (source.witnesses.length > 1 && target.layer !== "background")) {
            room.transitionImage(jobId, target, "discarded", now());
            return;
          }
          if (!room.transitionImage(jobId, target, "succeeded", now())) return;
          source.scene = { ...storeRoomScene(room.db, source, target.layer, image.data, image.mediaType), inputHash: target.inputHash };
          room.update(source);
          this.mediaChanged(room);
        })();
      } catch (error) {
        room.db.transaction(() => {
          if (room.transitionImage(jobId, target, controller.signal.aborted ? "discarded" : "failed", now()))
            this.mediaChanged(room);
        })();
        if (!controller.signal.aborted) throw error;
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
      if (availability.get(id) === active) return;
      availability.set(id, active);
      for (const [roomId, room] of this.stores) {
        if (this.deciding.has(roomId) || this.timers.has(roomId)) this.reconsider(room, id);
      }
    });
  }
  private reconsider(room: RoomStore, roleId?: string) {
    const id = room.info.roomId;
    if (this.closed || this.running.has(id)) return;
    const state = room.read();
    if (!state.ready || (roleId && !state.seats.some(seat => seat.present && seat.roleId === roleId))) return;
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
  create(name: string, ids: string[], director: DirectorBinding | null = null, policy: StageEvidencePolicy = "isolated") {
    if (director)
      this.deps.validateDirector(director);
    const seats = [...new Set(ids)].map(id => this.deps.seat(id));
    const info = { metadataRevision: 0, roomId: randomUUID(), name, directorResourceId: director?.resourceId ?? null, directorModelName: director?.modelName ?? null, createdAt: this.deps.now().toISOString() };
    this.open(info, { seats, used: 0, pending: null, presented: null, ready: false, version: 0, waitReason: null }, policy);
    this.directory.add(info);
    return this.view(info.roomId);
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
  private publicSeat(s: RoomSeat) {
    return { roleId: s.roleId, name: s.name, present: s.present, assetId: s.assetId, outfitId: s.outfitId, homeAssetId: s.homeAssetId };
  }
  history(id: string, before?: number, limit?: number) {
    const { turns, nextBefore } = this.get(id).page(before, limit);
    return { nextBefore, turns: turns.map(({ preSeat, seatSnapshot, ...turn }) =>
      ({ ...turn, ...(seatSnapshot ? { seatSnapshot: this.publicSeat(seatSnapshot) } : {}) })) };
  }
  speechTurn(id: string, turnId: string, revision: number) {
    const turn = this.get(id).find(turnId);
    return turn && !turn.deleted && turn.revision === revision &&
      (turn.status === "completed" || (turn.status === "generating" && turn.segments.length > 0)) ? turn : undefined;
  }
  private seats(state: State) {
    return state.seats.map(s => ({ ...this.publicSeat(s), present: s.present && this.deps.exists(s.roleId), available: this.deps.available(s.roleId) }));
  }
  view(id: string, previousVersion?: number) {
    const room = this.get(id);
    const state = room.read();
    // 单次提交最多封存上一棒并追加新棒。跨版本、首次连接和重连都发送最近一页。
    const incremental = previousVersion !== undefined && state.version === previousVersion + 1;
    const page = this.history(id, undefined, incremental ? 2 : 40);
    const last = page.turns.at(-1);
    return { ...room.info, ...this.stageMetadata(room), version: state.version, mediaVersion: state.mediaVersion ?? 0,
      imageJob: last && !last.deleted ? room.imageJob(last) ?? null : null, ledger: state.ledger, boundary: state.boundary, used: state.used, pending: state.pending,
      presented: state.presented, waitReason: state.waitReason, ...page,
      ...(incremental ? { baseVersion: previousVersion } : {}),
      seats: this.seats(state) };
  }
  streamUpdate(id: string, previousVersion: number, previousMediaVersion?: number) {
    const room = this.get(id);
    const state = room.read();
    // 图片可回填两棒以外的历史，不能用仅含末两棒的增量代替。
    if (previousMediaVersion !== undefined && previousMediaVersion !== (state.mediaVersion ?? 0))
      return { event: "snapshot", data: this.view(id) } as const;
    if (state.version === previousVersion) return { event: "metadata", data: { ...room.info, ...this.stageMetadata(room), seats: this.seats(state) } } as const;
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
    state.version++;
    room.save(state);
  }
  private publish(id: string) { this.events.emit(id); }
  private appendUnit(room: RoomStore, turn: RoomTurn, unit: RoomPublishedSegment) {
    const start = turn.content.length;
    if (unit.turnId !== turn.turnId || unit.revision !== turn.revision || unit.speakerRoleId !== turn.speakerRoleId ||
        unit.ordinal !== turn.segments.length || unit.segmentId !== anchor(turn) + "/" + unit.ordinal ||
        unit.startOffset < start || unit.endOffset > start + unit.sourceText.length || !unit.text ||
        unit.sourceText.slice(unit.startOffset - start, unit.endOffset - start) !== unit.text)
      throw new Error("ROOM_PUBLICATION_RANGE_INVALID");
    room.appendUnit(unit);
    turn.content += unit.sourceText;
    turn.segments.push(roomSegment(unit));
    if (unit.ordinal === 0) room.stageEffect(turn, "deliver", { witnesses: turn.witnesses });
  }
  private async publishSegment(room: RoomStore, expected: RoomTurn, signal: AbortSignal, unit: RoomPublishedSegment) {
    if (this.closed || signal.aborted || unit.roomId !== room.info.roomId || unit.turnId !== expected.turnId ||
        unit.revision !== expected.revision || unit.speakerRoleId !== expected.speakerRoleId) return "stale" as const;
    const accepted = room.db.transaction(() => {
      const turn = room.latest();
      if (!turn || turn.deleted || turn.sealed || turn.status !== "generating" || anchor(turn) !== anchor(expected) ||
          turn.segments.length !== unit.ordinal || unit.segmentId !== anchor(turn) + "/" + unit.ordinal) return false;
      this.appendUnit(room, turn, unit);
      room.update(turn);
      this.changed(room, room.read());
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
          !state.seats.some(s => s.roleId === roleId && s.present) ||
          state.seats.some(s => s.present && this.deps.available(s.roleId) && !turn.witnesses.includes(s.roleId))) {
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
      turn.status = "interrupted";
      const state = room.read();
      state.waitReason = "INTERRUPTED";
      room.db.transaction(() => { room.clearEffects(turn); room.update(turn); this.changed(room, state); })();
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
      state.presented = last ? anchor(last) : null;
      state.ready = false;
      delete state.activePlayerTurnId;
      state.pending = null;
      state.waitReason = "PLAYER";
    });
  }
  private seal(room: RoomStore) {
    const last = room.latest();
    if (!last || last.sealed)
      return;
    last.sealed = true;
    last.deliveryPending = (last.status === "completed" || (last.status === "interrupted" && last.segments.length > 0)) &&
      last.witnesses.length > 0;
    if (last.deliveryPending) room.enqueue(last);
    if (last.deliveryPending) this.deps.stageEvidence?.seal(room, last);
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
          if (this.deps.exists(roleId)) {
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
  private makeTurn(state: State, kind: RoomTurn["kind"], trigger: RoomTurn["trigger"], seat?: RoomSeat): RoomTurn {
    return { turnId: randomUUID(), revision: 1, seq: 0, kind, trigger, speakerRoleId: seat?.roleId ?? null,
      ...(seat ? { preSeat: { ...seat }, seatSnapshot: { ...seat } } : {}), name: seat?.name ?? (kind === "user" ? "我" : "旁白"), assetId: seat?.assetId ?? null, content: "", segments: [],
      status: "generating", witnesses: state.seats.filter(s => s.present && this.deps.available(s.roleId)).map(s => s.roleId),
      sealed: false, deliveryPending: false, createdAt: this.deps.now().toISOString() };
  }
  private finish(turn: RoomTurn, text: string, breaks: number[] = []) {
    turn.content = text;
    // 兼容整棒只返回无引号短答的角色。有对白标记时按剧场规则处理动作与旁白。
    const plainReply = turn.kind === "role" && !/[“「『]/u.test(text);
    const mode = turn.kind === "user" || plainReply ? "chat" : "story";
    turn.segments = segmentMessage(text, mode, breaks, turn.name).map(s => ({ ...s, segmentId: anchor(turn) + "/" + s.ordinal }));
    turn.status = "completed";
  }
  private projectInteractions(room: RoomStore, turn: RoomTurn) {
    room.interactions.record(turn, roomInteractionSignals(turn), room.recent(), this.deps.now().toISOString());
  }
  private commitActor(room: RoomStore, turn: RoomTurn, result: RoomActorResult) {
    if (!result.text.startsWith(turn.content)) throw new Error("ROOM_OUTPUT_PREFIX_CONFLICT");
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
      if (task && (room.latest()?.turnId !== task.turnId ||
          !room.read().seats.some(s => s.roleId === task.roleId && s.present))) this.invalidateTask(room, task);
      this.deliver(room);
      this.publish(id);
      this.wake(id);
    }
    return this.view(id);
  }
  submit(id: string, key: string, text: string) {
    return this.command(id, key, "send:" + text, (room, state) => {
      const last = room.latest();
      if (last?.status === "generating") {
        last.status = "interrupted";
        room.clearEffects(last);
        room.update(last);
      }
      this.seal(room);
      const turn = this.makeTurn(state, "user", "user");
      turn.replyToTurnId = last?.turnId ?? null;
      turn.before = sceneBefore(state,turn.witnesses);
      const cast = turn.before.cast ?? [];
      const { targets } = playerAddress(text, cast);
      if (targets.length) turn.addressedTo = targets;
      // 先读完整原文。仅允许在场者的明确呼语置于场记之前，不从转述或假设中截取日期。
      const lead = /^\s*[@＠]?([^，,:：\s]+)[，,:：\s]+/u.exec(text);
      const addressed = lead && cast.some(s => s.name === lead[1]);
      if (startsLaterScene([{ content: text }]) ||
          (addressed && startsLaterScene([{ content: text.slice(lead[0].length) }]))) {
        turn.boundary = state.boundary = {
          sourceTurnId: turn.turnId, sourceRevision: turn.revision,
          generation: (state.boundary?.generation ?? 0) + 1, reason: "explicit_later_scene",
        };
        const ledger = preparePublicRoomScene(state.ledger, state.seats, true);
        if (ledger) turn.afterLedger = state.ledger = ledger;
      }
      this.finish(turn, text);
      room.insert(turn);
      this.projectInteractions(room, turn);
      state.activePlayerTurnId = turn.turnId;
      state.used = 0;
      state.redo = null;
      state.pending = null;
      state.presented = anchor(turn);
      state.ready = true;
      state.waitReason = null;
    }, () => {
      this.typing.delete(id);
      this.running.get(id)?.controller.abort();
    });
  }
  nominate(id: string, key: string, roleId: string, turnId: string | null, revision: number | null) {
    return this.command(id, key, JSON.stringify(["nominate", roleId, turnId, revision]), (room, state) => {
      const last = room.latest();
      if ((last?.turnId ?? null) !== turnId || (last?.revision ?? null) !== revision)
        throw conflict("房间已有新发言，请重新点名");
      if (!state.seats.some(s => s.roleId === roleId && s.present) || !this.deps.available(roleId) || !this.deps.canSpeak(roleId))
        throw conflict("角色当前不可点名");
      state.pending = roleId;
      state.ready = !last || state.presented === anchor(last) || state.redo === last.turnId;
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
      // 明确点名优先于自动导演。实际领取前 startTurn 还会复核输入、版本和席位。
      state.presented = anchor(turn);
      state.ready = true;
      this.changed(room, state);
      return true;
    })();
    if (handoff) {
      this.publish(id);
      this.wake(id);
    }
    return this.view(id);
  }
  resume(id: string, key: string) {
    return this.command(id, key, "continue", (room, state) => {
      const t = room.latest();
      if (t && (t.status === "generating" || (!t.deleted && t.status === "completed" && state.presented !== anchor(t))))
        throw conflict("请先读完当前发言");
      delete state.activePlayerTurnId;
      state.used = 0;
      state.ready = true;
      state.waitReason = null;
    });
  }
  revise(id: string, key: string, turnId: string, revision: number, operation: "retract" | "regenerate") {
    return this.command(id, key, JSON.stringify([operation, turnId, revision]), (room, state) => {
      const t = room.latest();
      if (!t || t.turnId !== turnId || t.revision !== revision || t.sealed || t.deleted || t.status === "generating")
        throw conflict("只能修改尚未封存的末棒");
      if (operation === "regenerate" && (!t.speakerRoleId || !state.seats.some(s => s.roleId === t.speakerRoleId && s.present) || !this.deps.available(t.speakerRoleId)))
        throw conflict("原发言人当前无法重演");
      state.presented = null;
      state.pending = null;
      // V3 投递回执同时承载旧修订的补偿。提交后逐库处理，断电后按原序号和修订幂等重放。
      room.enqueue(t);
      room.invalidate(t, this.deps.now().toISOString());
      resetRevision(state, t);
      if (operation === "retract") {
        delete t.boundary;
        t.deleted = true;
        t.sealed = true;
        state.ready = false;
        state.redo = null;
        state.waitReason = "PLAYER";
        if (t.trigger === "director" && t.status === "completed") state.used = Math.max(0, state.used - 1);
      } else {
        // 受理重演时立即换版。即便原角色仍忙，旧语音和图片回调也不得生效。
        if (t.trigger === "director" && t.status !== "completed") state.used++;
        t.revision++;
        t.status = "generating";
        state.redo = t.turnId;
        state.ready = true;
        state.waitReason = null;
      }
      room.update(t);
    }, () => this.cancelImages(id, turnId, revision));
  }
  presence(id: string, key: string, roleId: string, present: boolean) {
    return this.command(id, key, JSON.stringify(["presence", roleId, present]), (_room, state) => {
      let seat = state.seats.find(s => s.roleId === roleId);
      if (seat?.present === present) return false as const;
      if (!seat) {
        seat = this.deps.seat(roleId);
        state.seats.push(seat);
      }
      seat.present = present;
      if (!present && state.pending === roleId)
        state.pending = null;
      return;
    });
  }
  input(id: string, client: string, active: boolean) {
    this.get(id);
    const clients = this.typing.get(id) ?? new Map<string, number>();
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
    const last = room.latest();
    const redo = last && state.redo === last.turnId ? last : null;
    if (continuation && (last?.turnId !== continuation.turnId || last.revision !== continuation.revision ||
        last.status !== "generating" || last.sealed || last.deleted || last.speakerRoleId !== continuation.roleId)) return;
    if (!continuation && !redo && last && (last.status === "generating" ||
        (!last.deleted && last.status === "completed" && state.presented !== anchor(last)))) return;
    const nominated = continuation?.roleId ?? redo?.speakerRoleId ?? state.pending;
    const recent = room.recent();
    const active = !nominated && state.activePlayerTurnId
      ? recent.find(t => t.turnId === state.activePlayerTurnId) ?? room.find(state.activePlayerTurnId) : undefined;
    const player = active?.kind === "user" && active.status === "completed" && !active.deleted ? active : undefined;
    const eligibility = () => {
      const present = state.seats.filter(seat => seat.present && this.deps.exists(seat.roleId));
      const seats = present.filter(seat => this.deps.available(seat.roleId));
      const audience = seats.map(seat => seat.roleId);
      const selection = speakerEligibility(state, last, player, nominated, seats, roleId => !!continuation || this.deps.canSpeak(roleId));
      const eligible = selection.candidates.map(seat => seat.roleId);
      const remaining = present.length - state.used;
      const key = JSON.stringify([last && anchor(last), audience, eligible, remaining, state.used,
        room.info.directorResourceId, room.info.directorModelName]);
      return { ...selection, seats, audience, eligible, remaining, key };
    };
    const { seats, audience, candidates, eligible, requested, manual, remaining, key } = eligibility();
    if (!candidates.length || (!manual && remaining <= 0)) {
      state.ready = false;
      delete state.planned;
      state.waitReason = nominated ? "ROLE_UNAVAILABLE" : "PLAYER";
      room.db.transaction(() => {
        if (redo) {
          redo.status = "interrupted";
          if (redo.trigger === "director") state.used = Math.max(0, state.used - 1);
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
      const ranked = planned || requested ? [] : rankSpeakers(eligible, audience, recent,
        room.interactions.openFor(audience, last?.seq ?? 0), room.interactions.activity(eligible));
      const quick = planned ? undefined : fastDecision(requested, player, ranked, last, state.used);
      let direction = planned ?? quick;
      if (!direction || planned) {
        direction ??= localDecision(ranked, last?.kind === "role" && state.used > 0);
        try {
          const { directorResourceId, directorModelName } = room.info;
          // 旧版删除资源后外键可能只清空编号。残留的显式选择不能悄悄切为自动。
          if ((directorResourceId !== null || directorModelName !== null) && (!directorResourceId || !directorModelName))
            throw new AppError(409, "ROOM_DIRECTOR_UNAVAILABLE", "原导演服务已失效，请更换或解除绑定");
          const binding = directorResourceId && directorModelName ? { resourceId: directorResourceId, modelName: directorModelName } : null;
          if (planned) {
            if (binding) this.deps.validateDirector(binding);
          } else {
            const decision = await this.deps.direct(binding, ranked, seats, recent, remaining, controller.signal);
            if (decision && (decision.kind !== "speak" || eligible.includes(decision.roleId))) direction = decision;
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
        delete state.planned;
        state.ready = false;
        state.waitReason = "PLAYER";
        this.changed(room, state);
        this.publish(id);
        return;
      }
      const selected = direction.kind === "speak" ? direction.roleId : null;
      const seat = (continuation ? last?.seatSnapshot : undefined) ?? redo?.preSeat ?? redo?.seatSnapshot ??
        (selected ? candidates.find(candidate => candidate.roleId === selected) : candidates[0]);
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
      const turn = continuation ? last! : redo ?? this.makeTurn(state, cue ? "narrator" : "role", manual ? "nomination" : "director", cue ? undefined : seat);
      room.db.transaction(() => {
        // 工程或计划续行仍是原来这一棒，不挤占点名、不增加自动交棒次数。
        if (continuation) {
          state.waitReason = null;
          this.changed(room, state);
          return;
        }
        if (!redo) {
          turn.replyToTurnId = last?.turnId ?? null;
          turn.before = sceneBefore(state,turn.witnesses);
          if (direction.kind === "speak") {
            // 接话只能引用本人见证的公开内容。点名或导演省略对象时自然接上一位。
            const canReply = (t: RoomTurn) => sharedWith(t.witnesses, turn.witnesses) && t.speakerRoleId !== seat.roleId;
            const latest = recent.at(-1);
            const replyId = direction.replyToTurnId ?? ranked.find(item => item.roleId === seat.roleId)?.replyToTurnId;
            const source = player && player.turnId === replyId && canReply(player) ? player :
              recent.find(t => t.turnId === replyId && canReply(t));
            // 刚回场时不把离场前的旧问题自动当成当前提问，也不让演员把本人上一棒当成提问者。
            const target = source ?? (latest && canReply(latest) ? latest : undefined);
            turn.replyToTurnId = target?.turnId ?? null;
            if (target) turn.replyToRevision = target.revision;
            turn.beatIntent = direction.replyToTurnId && !source ? "" : direction.beatIntent ?? "";
            const fallback = target?.kind === "user" ? "player" : target?.speakerRoleId;
            const validRecipient = (id: string) => id === "player" || (id !== seat.roleId && turn.witnesses.includes(id));
            const recipients = [...new Set(direction.addressedTo)].filter(validRecipient);
            turn.explicitHandoff = recipients.some(id => id !== "player");
            // [] 是明确面向全场。缺省或全部非法时，优先回到仍在场的原说话人。
            turn.addressedTo = !recipients.length && direction.addressedTo?.length !== 0 && fallback && validRecipient(fallback)
              ? [fallback] : recipients;
          }
        }
        if (redo) {
          state.redo = null;
        }
        else {
          this.seal(room);
          if (cue)
            this.finish(turn, cue);
          room.insert(turn);
          if (cue) this.projectInteractions(room, turn);
          if (!manual)
            state.used++;
        }
        state.pending = null;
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
        const requiredWitnesses = isRoomSummaryHiddenByWitness(seat, turn)
          ? [seat.roleId, ...turn.witnesses]
          : undefined;
        const history = room.actorHistory(
          seat.roleId,
          turn.seq,
          seat.summarizedThrough,
          ROOM_STAGE_HISTORY_LIMIT,
          requiredWitnesses,
        );
        // 摘要前的接续原话单独读取，绝不扩大历史或阶段证据窗口。
        const replySource = turn.replyToTurnId && !history.some(t => t.turnId === turn.replyToTurnId)
          ? room.find(turn.replyToTurnId) : undefined;
        const input: RoomActorInput = { roomId: id, name: room.info.name, turn, seat: { ...seat }, history, signal: controller.signal,
          stagePolicy: room.stagePolicy(),
          publication: { publish: unit => this.publishSegment(room, turn, controller.signal, unit) },
          ...(replySource?.witnesses.includes(seat.roleId) && { replySource }),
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
        if (!continuation) await this.deps.enrich(input);
        controller.signal.throwIfAborted();
        const reply = await this.deps.actor(input);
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
      if (this.closed || !turn || anchor(turn) !== anchor(expected) || turn.scene || turn.status !== "completed") return;
      const option = this.deps.scenes.automatic(turn, room.read().lastAutomaticImageAt, this.deps.now());
      if (option) void this.startImage(room.info.roomId, turn.turnId, turn.revision, option.layer, option.config)
        .catch(() => {}); // 受理后失败由房间任务状态展示，不自动重试。
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SCENE_IMAGE_NOT_CONFIGURED") return;
      console.warn("ROOM_AUTO_IMAGE_UNAVAILABLE", error instanceof Error ? error.name : "CONFIG_ERROR");
    }
  }
  /** 正常结算和跨库重启共用提交点。每次重读房间的稳定前缀，绝不以领取时的空棒覆盖它。 */
  private settleActor(room: RoomStore, expected: RoomTurn, result: RoomActorResult | undefined, interrupted: boolean) {
    const pending = room.db.transaction(() => {
      const turn = room.latest();
      if (!turn || anchor(turn) !== anchor(expected) || turn.deleted || turn.sealed || turn.status !== "generating") return;
      const state = room.read();
      state.ready = false;
      if (result?.pendingTask) {
        if (result.seat) turn.seatSnapshot = result.seat;
        state.waitReason = "TOOL_BACKGROUND";
      } else if (result) {
        this.commitActor(room, turn, result);
        const member = state.seats.find(s => s.roleId === turn.speakerRoleId);
        if (member && turn.seatSnapshot) Object.assign(member, { ...turn.seatSnapshot, present: member.present });
        if (turn.afterLedger) state.ledger = turn.afterLedger;
        state.background = turn.segments.slice().reverse().find(s => s.background)?.background ?? turn.before?.background ?? null;
        state.waitReason = null;
      } else {
        room.clearEffects(turn);
        turn.status = interrupted || turn.segments.length ? "interrupted" : "failed";
        state.waitReason = turn.status === "interrupted" ? "INTERRUPTED" : "ACTOR_FAILED";
        if (turn.trigger === "director") state.used = Math.max(0, state.used - 1);
      }
      room.update(turn);
      if (result && !result.pendingTask) this.projectInteractions(room, turn);
      this.changed(room, state);
      return result?.pendingTask;
    })();
    if (pending) this.pendingTasks.set(room.info.roomId, pending);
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
      if (last?.status === "generating" && room.read().redo !== last.turnId) {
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
