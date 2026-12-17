import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from "node:events";
import { AppError } from "../../domain/errors.js";
import { storeRoomScene, type RoomSceneGenerator } from "../media/room-scenes.js";
import type { SceneImageLayerMode } from "../../domain/scene-image.js";
import { resolveSpritePerformance } from "../../domain/appearance.js";
import { segmentMessage } from "../../domain/message-segments.js";
import { segmentDirectives } from "../../domain/segment-performance.js";
import { ROOM_STAGE_HISTORY_LIMIT, type RoomActorInput, type RoomActorResult } from "./room-actor.js";
import { playerAddress } from "./room-address.js";
import { startsLaterScene } from "./dialogue-continuity.js";
import { preparePublicRoomScene } from "./room-ledger.js";
import type { RoomTaskAnchor } from "./task-lifecycle.js";
import type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";

export type { RoomSceneState, RoomSeat, RoomTurn } from "./room-turn.js";

import type { RoomState as State, Direction, DirectorBinding, RoomIndex } from "../../domain/room-turn.js";
export type { Direction, DirectorBinding, RoomIndex } from "../../domain/room-turn.js";
import { RoomDirectory, RoomStore } from "../../storage/conversation/room-store.js";

interface RoomDeps {
  now(): Date;
  index: Database.Database;
  root: string;
  scenes: RoomSceneGenerator;
  seat(id: string): RoomSeat;
  available(id: string): boolean;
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
  direct(binding: DirectorBinding | null, candidates: RoomSeat[], present: RoomSeat[], history: RoomTurn[], remaining: number, signal: AbortSignal): Promise<Direction>;
  remember(roleId: string, room: RoomIndex, turn: RoomTurn): void;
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
    for (const job of this.running.values())
      if (job.roleId === roleId)
        job.controller.abort();
  }
  private readonly failures = new Map<string, number>();
  private readonly deciding = new Map<string, AbortController>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly images = new Map<string, {
    controller: AbortController;
    promise: Promise<void>;
  }>();
  sceneOptions(id: string, turnId: string, revision: number) {
    const turn = this.get(id).latest();
    if (!turn || turn.turnId !== turnId || turn.revision !== revision)
      throw conflict("发言已更新");
    return this.deps.scenes.options(turn);
  }
  async generateScene(id: string, turnId: string, revision: number, layer: SceneImageLayerMode) {
    const room = this.get(id), turn = room.latest();
    if (!turn || turn.turnId !== turnId || turn.revision !== revision || turn.deleted)
      throw conflict("发言已更新");
    if (turn.scene?.layer === layer)
      return this.view(id);
    const key = JSON.stringify([id, turnId, revision, layer]);
    const active = this.images.get(key);
    if (active) {
      await active.promise;
      return this.view(id);
    }
    const controller = new AbortController();
    const work = (async () => {
      const image = await this.deps.scenes.generate(turn, layer, controller.signal);
      const latest = room.latest();
      if (this.closed || !latest || latest.turnId !== turnId || latest.revision !== revision || latest.deleted)
        throw conflict("过场图所属发言已变更");
      room.db.transaction(() => {
        latest.scene = storeRoomScene(room.db, turn, layer, image.data, image.mediaType);
        room.update(latest);
        this.changed(room, room.read());
      })();
      this.publish(id);
    })();
    this.images.set(key, { controller, promise: work });
    try {
      await work;
      return this.view(id);
    }
    finally {
      this.images.delete(key);
    }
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
  constructor(private readonly deps: RoomDeps) { this.directory = new RoomDirectory(deps.index); }
  private readonly unavailable = new Map<string, AppError>();
  list() {
    return this.directory.list().map(item => {
      const failure = this.unavailable.get(item.roomId);
      return failure ? { ...item, unavailable: failure.code } : item;
    });
  }
  create(name: string, ids: string[], director: DirectorBinding | null = null) {
    if (director)
      this.deps.validateDirector(director);
    const seats = [...new Set(ids)].map(id => this.deps.seat(id));
    const info = { metadataRevision: 0, roomId: randomUUID(), name, directorResourceId: director?.resourceId ?? null, directorModelName: director?.modelName ?? null, createdAt: this.deps.now().toISOString() };
    this.open(info, { seats, used: 0, pending: null, presented: null, ready: false, version: 0, waitReason: null });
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
      this.publish(id);
    }
    return info;
  }
  private open(info: RoomIndex, initial?: State) {
    const dir = join(this.deps.root, "rooms", info.roomId);
    const path = join(dir, "room.sqlite");
    if (initial) mkdirSync(dir, { recursive: true });
    else if (!existsSync(path)) throw new AppError(503, "ROOM_STORAGE_MISSING", "房间文件缺失，请恢复后重试");
    const room = new RoomStore(path, info, initial);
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
    return turn && !turn.deleted && turn.revision === revision && turn.status === "completed" ? turn : undefined;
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
    return { ...room.info, version: state.version, ledger: state.ledger, boundary: state.boundary, used: state.used, pending: state.pending,
      presented: state.presented, waitReason: state.waitReason, ...page,
      ...(incremental ? { baseVersion: previousVersion } : {}),
      seats: this.seats(state) };
  }
  streamUpdate(id: string, previousVersion: number) {
    const room = this.get(id);
    const state = room.read();
    if (state.version === previousVersion) return { event: "metadata", data: { ...room.info, seats: this.seats(state) } } as const;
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
  hasWork(roleId: string) { return [...this.running.values()].some(job => job.roleId === roleId); }
  private changed(room: RoomStore, state: State) {
    state.version++;
    room.save(state);
  }
  private publish(id: string) { this.events.emit(id); }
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
      room.db.transaction(() => { room.update(turn); this.changed(room, state); })();
      this.publish(id);
    }
    if (this.deps.exists(task.roleId)) this.deps.taskInvalidated(task);
  }
  end(id: string, key: string) {
    return this.command(id, key, "end", (room, state) => {
      if (room.latest()?.status === "generating")
        throw conflict("请等待当前棒生成结束");
      const last = room.latest();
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
    last.deliveryPending = last.status === "completed" && last.witnesses.length > 0;
    if (last.deliveryPending) room.enqueue(last);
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
          if (turn && this.deps.exists(roleId)) this.deps.remember(roleId, room.info, turn);
          room.acknowledge(roleId, seq, revision);
        } catch (error) {
          if (!failed && !this.deliveryRetries.has(id))
            console.warn("ROOM_MEMORY_DELIVERY_PENDING", id, error instanceof Error ? error.name : "STORAGE_ERROR");
          failed = true;
          break;
        }
      }
    }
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
  private commitActor(turn: RoomTurn, result: RoomActorResult) {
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
  private command(id: string, key: string, operation: string, fn: (room: RoomStore, state: State) => void | false) {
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
      this.deciding.get(id)?.abort();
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
        room.update(last);
        this.running.get(id)?.controller.abort();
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
      state.activePlayerTurnId = turn.turnId;
      state.used = 0;
      state.redo = null;
      state.pending = null;
      state.presented = anchor(turn);
      state.ready = true;
      state.waitReason = null;
      this.typing.delete(id);
    });
  }
  nominate(id: string, key: string, roleId: string, turnId: string | null, revision: number | null) {
    return this.command(id, key, JSON.stringify(["nominate", roleId, turnId, revision]), (room, state) => {
      const last = room.latest();
      if ((last?.turnId ?? null) !== turnId || (last?.revision ?? null) !== revision)
        throw conflict("房间已有新发言，请重新点名");
      if (!state.seats.some(s => s.roleId === roleId && s.present) || !this.deps.available(roleId))
        throw conflict("角色当前不可点名");
      state.pending = roleId;
      state.ready = !last || state.presented === anchor(last);
      state.waitReason = null;
    });
  }
  presented(id: string, turnId: string, revision: number, segmentId: string) {
    const key = JSON.stringify(["presented", turnId, revision, segmentId]);
    return this.command(id, key, key, (room, state) => {
      const t = room.latest();
      if (t?.turnId !== turnId || t.revision !== revision || t.status !== "completed" || t.segments.at(-1)?.segmentId !== segmentId)
        throw conflict("只能确认当前发言的末段");
      state.presented = anchor(t);
      state.ready = true;
    });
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
      if (operation === "retract") {
        const member = state.seats.find(s => s.roleId === t.speakerRoleId);
        if (member && t.preSeat)
          state.seats[state.seats.indexOf(member)]={...t.preSeat,present:member.present};
        restoreScene(state, t.before);
        delete t.afterLedger;
        delete t.boundary;
        t.deleted = true;
        t.sealed = true;
        t.content = "";
        t.segments = [];
        t.deliveryPending = false;
        state.ready = false;
        state.redo = null;
        state.waitReason = "PLAYER";
        if (t.trigger === "director")
          state.used = Math.max(0, state.used - 1);
        room.update(t);
      }
      else {
        state.redo = t.turnId;
        state.ready = true;
        state.waitReason = null;
      }
    });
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
    const seats = state.seats.filter(s => s.present && this.deps.available(s.roleId));
    const last = room.latest();
    const redo = last && state.redo === last.turnId ? last : null;
    const nominated = continuation?.roleId ?? redo?.speakerRoleId ?? state.pending;
    const recent = room.recent();
    const active = !nominated && state.activePlayerTurnId
      ? recent.find(t => t.turnId === state.activePlayerTurnId) ?? room.find(state.activePlayerTurnId) : undefined;
    const player = active?.kind === "user" && active.status === "completed" && !active.deleted ? active : undefined;
    const address = player && playerAddress(player.content, player.before?.cast ?? []);
    let candidates = seats.filter(s => s.roleId !== last?.speakerRoleId);
    if (nominated) {
      candidates = seats.filter(s => s.roleId === nominated);
    } else if (address) {
      // 玩家直接点名时不等待导演。未被问到的同伴不抢答，暂时不发言的要求只管这一轮。
      candidates = candidates.filter(s => !address.silent.has(s.roleId) &&
        (address.ordered ? address.targets[state.used] === s.roleId : !address.called || s.roleId === address.called));
    }
    if (!candidates.length || (!nominated && state.used >= seats.length)) {
      state.ready = false;
      delete state.planned;
      state.waitReason = nominated ? "ROLE_UNAVAILABLE" : "PLAYER";
      this.changed(room, state);
      this.publish(id);
      return;
    }
    const controller = new AbortController();
    this.deciding.set(id, controller);
    const job = (async () => {
      const key = JSON.stringify([last && anchor(last), seats.map(s => s.roleId), state.used]);
      const planned = !nominated && state.planned?.key === key ? state.planned.direction : undefined;
      let direction: Direction = planned ?? {
        roleId: candidates[0]!.roleId,
        ...(address?.ordered && player ? { replyToTurnId: player.turnId, addressedTo: ["player"] } : {}),
      };
      // 两人房间的第一位说完后，另一人未被点到时也需要判断是否该把话交回玩家。
      const openHandoff = candidates.length === 1 && state.used > 0 && last?.kind === "role" &&
        !last.addressedTo?.includes(candidates[0]!.roleId);
      if (!planned && !nominated && !address?.ordered && (candidates.length > 1 || openHandoff) && last) {
        try {
          const { directorResourceId, directorModelName } = room.info;
          // 旧版删除资源后外键可能只清空编号。残留的显式选择不能悄悄切为自动。
          if ((directorResourceId !== null || directorModelName !== null) && (!directorResourceId || !directorModelName))
            throw new AppError(409, "ROOM_DIRECTOR_UNAVAILABLE", "原导演服务已失效，请更换或解除绑定");
          const binding = directorResourceId && directorModelName ? { resourceId: directorResourceId, modelName: directorModelName } : null;
          direction = await this.deps.direct(binding, candidates, seats, recent, seats.length - state.used, controller.signal);
        }
        catch (error) {
          if (controller.signal.aborted || this.closed || room.read().version !== state.version) return;
          if (error instanceof AppError && error.code === "ROOM_DIRECTOR_UNAVAILABLE") {
            state.ready = false;
            state.waitReason = error.code;
            this.changed(room, state);
            this.publish(id);
            return;
          }
          console.warn("ROOM_DIRECTOR_FALLBACK", id);
        }
      }
      if (controller.signal.aborted || this.closed || room.read().version !== state.version)
        return;
      if (!nominated && !planned) {
        state.planned = { key, direction };
        room.save(state);
      }
      if ([...this.typing.get(id)?.values() ?? []].some(until => until > Date.now())) {
        this.later(id, 200);
        return;
      }
      if ("yield" in direction) {
        delete state.planned;
        state.ready = false;
        state.waitReason = "PLAYER";
        this.changed(room, state);
        this.publish(id);
        return;
      }
      const selected = "roleId" in direction ? direction.roleId : null;
      const seat = (continuation ? last?.seatSnapshot : undefined) ?? redo?.preSeat ?? redo?.seatSnapshot ?? candidates.find(s => s.roleId === selected) ?? candidates[0]!;
      const cue = "cue" in direction ? direction.cue.trim() : null;
      const foreground = !continuation && !redo && (state.pending === seat.roleId ||
        address?.called === seat.roleId || !!address?.ordered && address.targets[state.used] === seat.roleId);
      if (!cue && foreground && !this.isRunning(seat.roleId) && this.deps.available(seat.roleId)) {
        const waiting = this.deps.prepareForeground?.(seat.roleId);
        if (waiting) {
          await waiting;
          // 等待期间可能已换棒、停机、开始输入，或者直聊已领取同一角色。
          if (controller.signal.aborted || this.closed || room.read().version !== state.version) return;
          if ([...this.typing.get(id)?.values() ?? []].some(until => until > Date.now())) {
            this.later(id, 200);
            return;
          }
        }
      }
      if (!cue && (!this.deps.available(seat.roleId) || this.isRunning(seat.roleId) || this.deps.busy(seat.roleId, foreground))) {
        if (state.waitReason !== "ROLE_BUSY") {
          state.waitReason = "ROLE_BUSY";
          this.changed(room, state);
          this.publish(id);
        }
        this.later(id, 500);
        return;
      }
      delete state.planned;
      const turn: RoomTurn = continuation ? last! : redo ? { ...redo, revision: redo.revision + 1, scene: null, status: "generating", segments: [], content: "" } : this.makeTurn(state, cue ? "narrator" : "role", nominated ? "nomination" : "director", cue ? undefined : seat);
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
          if ("roleId" in direction) {
            // 接话只能引用本人见证的公开内容。点名或导演省略对象时自然接上一位。
            const canReply = (t: RoomTurn) => t.witnesses.includes(seat.roleId) && t.speakerRoleId !== seat.roleId;
            const latest = recent.at(-1);
            const requested = player && player.turnId === direction.replyToTurnId && canReply(player) ? player :
              recent.find(t => t.turnId === direction.replyToTurnId && canReply(t));
            // 刚回场时不把离场前的旧问题自动当成当前提问，也不让演员把本人上一棒当成提问者。
            const target = requested ?? (latest && canReply(latest) ? latest : undefined);
            turn.replyToTurnId = target?.turnId ?? null;
            if (target) turn.replyToRevision = target.revision;
            turn.beatIntent = direction.replyToTurnId && !requested ? "" : direction.beatIntent ?? "";
            const fallback = target?.kind === "user" ? "player" : target?.speakerRoleId;
            const validRecipient = (id: string) => id === "player" || (id !== seat.roleId && turn.witnesses.includes(id));
            const recipients = [...new Set(direction.addressedTo)].filter(validRecipient);
            // [] 是明确面向全场。缺省或全部非法时，优先回到仍在场的原说话人。
            turn.addressedTo = !recipients.length && direction.addressedTo?.length !== 0 && fallback && validRecipient(fallback)
              ? [fallback] : recipients;
          }
        }
        if (redo) {
          restoreScene(state, turn.before);
          delete turn.afterLedger;
          room.update(turn);
          state.redo = null;
        }
        else {
          this.seal(room);
          if (cue)
            this.finish(turn, cue);
          room.insert(turn);
          if (!nominated)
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
      let deferred: RoomTaskAnchor | undefined;
      this.publish(id);
      try {
        const history = room.actorHistory(seat.roleId, turn.seq, seat.summarizedThrough, ROOM_STAGE_HISTORY_LIMIT);
        // 摘要前的接续原话单独读取，绝不扩大历史或阶段证据窗口。
        const replySource = turn.replyToTurnId && !history.some(t => t.turnId === turn.replyToTurnId)
          ? room.find(turn.replyToTurnId) : undefined;
        const input = { roomId: id, name: room.info.name, turn, seat: { ...seat }, history, signal: controller.signal,
          ...(replySource?.witnesses.includes(seat.roleId) && { replySource }),
          ...(state.activePlayerTurnId ? { activePlayerTurnId: state.activePlayerTurnId } : {}),
          ...(continuation ? { pendingTask: continuation } : {}),
          releaseSlot: () => {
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
        const result = await this.deps.actor(input);
        result.seat = input.seat;
        if (controller.signal.aborted || !this.deps.available(seat.roleId))
          throw conflict("发言已中断");
        deferred = result.pendingTask;
        if (deferred) {
          turn.seatSnapshot = result.seat;
          this.pendingTasks.set(id, deferred);
        } else {
          this.commitActor(turn, result);
        }
      }
      catch(error) {
        if(!controller.signal.aborted)console.warn("ROOM_ACTOR_FAILED",error instanceof Error?error.name:"MODEL_ERROR",error instanceof Error&&"code" in error?error.code:null);
        turn.status = controller.signal.aborted ? "interrupted" : "failed";
      }
      finally {
        if (room.latest()?.turnId === turn.turnId) {
          room.db.transaction(() => {
            room.update(turn);
            const current = room.read();
            const member = current.seats.find(s => s.roleId === seat.roleId);
            if (turn.status === 'completed')
              current.background = turn.segments.slice().reverse().find(s => s.background)?.background ?? turn.before?.background ?? null;
            if(turn.status==="completed" && turn.afterLedger)current.ledger=turn.afterLedger;
            if (turn.status === 'completed' && member && turn.seatSnapshot)
              Object.assign(member, { ...turn.seatSnapshot, present: member.present });
            if (deferred) {
              current.waitReason = "TOOL_BACKGROUND";
            } else if (turn.status !== "completed") {
              current.waitReason = "ACTOR_FAILED";
              if (!nominated)
                current.used = Math.max(0, current.used - 1);
            }
            this.changed(room, current);
          })();
        }
        this.running.delete(id);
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
      if (last?.status === "generating")
        room.db.transaction(() => {
          const saved = this.deps.recovered(last, info.roomId);
          if (saved?.pendingTask) {
            this.pendingTasks.set(info.roomId, saved.pendingTask);
            if (saved.seat) last.seatSnapshot = saved.seat;
          } else if (saved)
            this.commitActor(last, saved);
          else
            last.status = "interrupted";
          room.update(last);
          const state = room.read();
          state.ready = false;
          state.waitReason = saved?.pendingTask ? "TOOL_BACKGROUND" : saved ? null : "INTERRUPTED";
          if(saved && !saved.pendingTask){
            if(last.afterLedger)state.ledger=last.afterLedger;
            state.background=last.segments.slice().reverse().find(s=>s.background)?.background??last.before?.background??null;
            const seat=state.seats.find(s=>s.roleId===last.speakerRoleId);
            if(seat&&last.seatSnapshot)Object.assign(seat,{...last.seatSnapshot,present:seat.present});
          }
          if (!saved && last.trigger === "director")
            state.used = Math.max(0, state.used - 1);
          this.changed(room, state);
        })();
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
    for(const timer of this.deliveryRetries.values())clearTimeout(timer);
    for (const timer of this.timers.values())
      clearTimeout(timer);
    for (const c of this.deciding.values())
      c.abort();
    for (const job of this.running.values())
      job.controller.abort();
    for (const image of this.images.values())
      image.controller.abort();
    await Promise.allSettled([...this.jobs, ...[...this.images.values()].map(i => i.promise)]);
    for (const room of this.stores.values())
      room.db.close();
  }
}
