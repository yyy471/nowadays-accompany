import { AppError } from "../../domain/errors.js";
import { selectGuardrailRules } from "../../domain/dialogue-preset.js";
import { directAudience, experiencePermission } from "../../domain/experience-visibility.js";
import type { RoomTurn } from "../../domain/room-turn.js";
import { readStageCardSetFromPayload, resolveActiveStage } from "../../domain/stage-card.js";
import { stageEvidenceFingerprint, type MainStageScope, type RoomStageDelivery,
  type RoomStagePolicyState } from "../../domain/stage-evidence-scope.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { MainStageCandidateStore, type MainStageCandidate } from "../../storage/conversation/main-stage-candidate-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { StageVerificationStore } from "../../storage/conversation/stage-verification-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { evaluateRoomStage, sameMainEntry, stageRules, type RoomStageSource } from "./roleplay/stages/evidence-policy.js";
import type { StageProgressionVerifier } from "./stage-progression-verifier.js";

type Main = NonNullable<ReturnType<typeof readMain>>;
type Verifier = Pick<StageProgressionVerifier, "reviewRoomEvidence" | "trackRoomReview" | "replyFrozen">;
type Lookup = (id: string) => RoomStore;

function readMain(storage: RoleStorage, roleId: string, roomId: string, policy: RoomStagePolicyState) {
  const { business } = storage;
  const role = business.getRole(roleId);
  const cards = readStageCardSetFromPayload(role.definition.payload);
  if (!cards) return;
  const window = business.getDefaultWindow(roleId);
  const ledger = new SceneLedgerStore(business.db, roleId);
  const record = ledger.getWindowState(window.windowId, window.dialogueMode);
  const stage = resolveActiveStage(cards, record.state.progression);
  if (!stage?.transitions.length ||
      (record.state.progression?.currentStageId && record.state.progression.currentStageId !== stage.stageId)) return;
  const scope: MainStageScope = { roleId, roomId, windowId: window.windowId, target: "main",
    currentStageId: stage.stageId, stageEntryId: record.stageEntryId, cardRevision: role.definitionRevision,
    policy: policy.policy, policyRevision: policy.revision, ledgerVersion: record.version,
    evidenceVersion: new StageVerificationStore(business.db, roleId).readEvidence(window.windowId).version };
  return { scope, ledger, mode: window.dialogueMode, locked: record.state.progression?.stageLocked === true,
    rules: stageRules(scope, stage, cards.stages),
    title: stage.title, name: role.displayName };
}

function readSources(room: RoomStore, store: MainStageCandidateStore, scope: MainStageScope,
    turns: RoomTurn[]): RoomStageSource[] {
  const sources: RoomStageSource[] = [];
  for (const turn of turns) {
    const permit = room.stageDelivery(turn.turnId, turn.revision, scope.roleId);
    if (!permit || permit.policy === "isolated" || !sameMainEntry(permit.scope, scope) ||
        (permit.policy === "allow_main_review" && scope.policy === "allow_main_auto_apply")) return [];
    const mirror = store.source(scope.roomId, turn.turnId, turn.revision);
    if (!mirror || mirror.content !== turn.content || mirror.seq !== turn.seq ||
        mirror.speakerRoleId !== turn.speakerRoleId) return [];
    sources.push({ turn, ref: mirror.ref });
  }
  return sources.sort((a, b) => a.turn.seq - b.turn.seq);
}

function assess(room: RoomStore, main: Main, frozen: MainStageScope, sources: RoomStageSource[],
    ruleId: string, proposedStageId: string, verified = false, confirmed = false, consumed = false) {
  if (!sources.length) return "stale";
  const corrections = room.stageCorrections(frozen.roleId, sources[0]!.turn.seq);
  return evaluateRoomStage({ frozen, current: main.scope, policy: room.stagePolicy(), sources, rules: main.rules,
    ruleId, proposedStageId, verified, confirmed, locked: main.locked, consumed, corrections });
}

/** 房间只在封存事务登记投递。回流先提交，角色库短事务分别准备与结算，中间才允许等待模型。 */
export class RoomStageEvidenceService {
  private readonly running = new Map<string, { roleId: string; room: RoomStore; controller: AbortController; work: Promise<void> }>();
  private readonly paused = new Map<string, Set<RoomStore>>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly access: RoleAccess, private readonly verifier: Verifier,
      private readonly exists: (id: string) => boolean, private readonly active: (id: string) => boolean,
      private readonly now: () => Date) {}

  private stamp() { return this.now().toISOString(); }

  seal(room: RoomStore, turn: RoomTurn) {
    if (turn.status !== "completed" || !turn.sealed || turn.deleted || turn.kind === "narrator" || turn.audienceSnapshot?.playerWitnessed === false) return;
    const policy = room.stagePolicy();
    if (policy.policy === "isolated") return;
    const roles = turn.kind === "user" ? turn.witnesses : turn.witnesses.filter(id => id === turn.speakerRoleId);
    for (const id of roles) {
      if (!this.exists(id)) continue;
      let scope: MainStageScope | undefined;
      try {
        scope = this.access.withStore(id, storage => {
          const main = readMain(storage, id, room.info.roomId, policy);
          return main?.locked ? undefined : main?.scope;
        });
      } catch {
        // 无法冻结主线权限时仅保留正常记忆投递，不在恢复时猜测旧入口。
        console.warn("ROOM_STAGE_SCOPE_UNAVAILABLE", room.info.roomId, id);
      }
      if (scope) room.enqueueStageEvidence(turn, scope, this.stamp());
    }
  }

  policyChanged(room: RoomStore, policy: RoomStagePolicyState) {
    for (const { roleId } of room.read().seats) {
      if (!this.exists(roleId)) continue;
      try {
        this.access.withStore(roleId, storage =>
          new MainStageCandidateStore(storage.business.db, roleId).reconcile(room.info.roomId, policy));
      } catch {
        // 分库离线时，投递队列仍保留降档后的授权上限，审核和提交均需再核对。
        console.warn("ROOM_STAGE_RECONCILE_PENDING", room.info.roomId, roleId);
      }
    }
    this.deliver(room);
  }

  deliver(room: RoomStore) {
    if (this.closed || !room.db.open) return;
    for (const item of room.pendingStageDeliveries()) {
      const { roleId, scope } = item;
      const key = room.info.roomId + "/" + roleId;
      if (this.running.has(key) || this.retries.has(key)) continue;
      if (!this.exists(roleId)) { room.finishStageDelivery(item, this.stamp(), true); continue; }
      if (!this.active(roleId)) { this.pause(roleId, room); continue; }
      const controller = new AbortController();
      const work = Promise.resolve().then(() => this.process(room, item, controller.signal))
        .then(() => {
          if (!this.closed && !controller.signal.aborted) room.finishStageDelivery(item, this.stamp());
        }).catch(() => {
          if (this.closed || controller.signal.aborted) return;
          console.warn("ROOM_STAGE_DELIVERY_PENDING", room.info.roomId, roleId);
          this.retries.set(key, setTimeout(() => {
            this.retries.delete(key);
            this.deliver(room);
          }, 2000));
        }).finally(() => {
          this.running.delete(key);
          if (!this.closed && !controller.signal.aborted && !this.retries.has(key)) this.deliver(room);
        });
      this.running.set(key, { roleId, room, controller, work });
      this.verifier.trackRoomReview(scope, work);
    }
  }

  private prepare(room: RoomStore, item: RoomStageDelivery) {
    const { roleId, turnId, revision } = item;
    const live = room.stageDelivery(turnId, revision, roleId);
    const turn = room.find(turnId);
    if (!live || !turn || turn.revision !== revision) return;
    const policy = room.stagePolicy();
    const roomId = room.info.roomId;
    return this.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const db = storage.business.db;
      const store = new MainStageCandidateStore(db, roleId);
      store.reconcile(roomId, policy);
      const main = readMain(storage, roleId, roomId, policy);
      const expire = () => store.expirePending(roomId, turnId, revision, this.stamp());
      if (!main || !sameMainEntry(item.scope, main.scope) || live.policy === "isolated") return expire();
      const player = turn.kind === "role" && turn.replyToTurnId ? room.find(turn.replyToTurnId) : undefined;
      // 组合证据只允许本次授权期间直接回应的玩家棒，不能把旧房间历史补投成新证据。
      if (player) {
        const original = room.stageDelivery(player.turnId, player.revision, roleId);
        if (!original || original.scope.policyRevision !== item.scope.policyRevision) return expire();
      }
      const frozen = { ...item.scope, policy: live.policy, policyRevision: live.policyRevision };
      const sources = readSources(room, store, frozen, player ? [player, turn] : [turn]);
      const candidates = main.rules.flatMap(rule => {
        const outcome = assess(room, main, frozen, sources, rule.ruleId, rule.toStageId);
        if (outcome !== "verify" && outcome !== "accumulation_unsupported") return [];
        const candidate = store.prepare(frozen, rule.ruleId, rule.toStageId, sources.map(s => s.ref), this.stamp());
        if (!candidate) return [];
        if (outcome === "accumulation_unsupported") {
          // 在投递准备事务中留痕。没有发生模型调用，不伪造调用或消耗其他出边的权限。
          store.change(candidate, "rejected", "ROOM_ACCUMULATION_UNSUPPORTED", this.stamp());
          return [];
        }
        return [{ candidate, rule }];
      });
      if (!candidates.length) return expire();
      const preset = new RoleDialoguePresetStore(db, roleId).getConfig();
      return { frozen, candidates, sources, identity: { roleName: main.name, alternatives: main.rules },
        guardrails: preset.guardrailsEnabled ? selectGuardrailRules(preset.guardrailRules) : [] };
    }).immediate());
  }

  private async process(room: RoomStore, item: RoomStageDelivery, signal: AbortSignal) {
    if (signal.aborted) return;
    const batch = this.prepare(room, item);
    if (!batch) return;
    const { frozen, candidates, sources, guardrails } = batch;
    const verdict = await this.verifier.reviewRoomEvidence(frozen, candidates.map(c => c.rule), sources, guardrails, signal, batch.identity)
      .catch(() => null);
    if (signal.aborted || this.closed || !this.exists(item.roleId) || !room.db.open) return;
    const roleId = item.roleId;
    this.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const store = new MainStageCandidateStore(storage.business.db, roleId);
      store.reconcile(room.info.roomId, room.stagePolicy());
      for (const { candidate: original } of candidates) {
        const c = store.get(original.candidateId);
        if (!c || c.status !== "pending") continue;
        const verified = !!verdict?.approved && verdict.ruleId === c.ruleId &&
          c.sourceEvidenceIds.every(id => verdict.evidenceMessageIds.includes(id));
        const checked = this.check(storage, store, room, c, verified, false);
        if (!checked || !this.active(roleId) || this.verifier.replyFrozen(roleId, c.scope.windowId)) {
          store.change(c, "stale", "CONTEXT_CHANGED", this.stamp());
          continue;
        }
        if (!store.consume(c, this.stamp())) {
          store.change(c, "stale", "ALREADY_CONSUMED", this.stamp());
          continue;
        }
        if (checked.outcome === "verify") {
          store.change(c, "rejected", !verdict ? "VERIFICATION_FAILED" :
            !verdict.approved && verdict.reason ? verdict.reason : "INSUFFICIENT_EVIDENCE", this.stamp());
        } else if (checked.outcome === "review_required") {
          store.change(c, "review_required", "VERIFIED", this.stamp());
        } else if (checked.outcome === "apply") {
          this.apply(store, c, checked.main);
        } else {
          store.change(c, "rejected", "ROOM_ACCUMULATION_UNSUPPORTED", this.stamp());
        }
      }
    }).immediate());
  }

  private check(storage: RoleStorage, store: MainStageCandidateStore, room: RoomStore,
      c: MainStageCandidate, verified: boolean, confirmed: boolean) {
    const { scope } = c;
    const consumed = store.consumed(c);
    const awaitingUser = c.status === "review_required";
    if (room.info.roomId !== scope.roomId || (awaitingUser && (!consumed || c.reason !== "VERIFIED"))) return;
    const main = readMain(storage, scope.roleId, scope.roomId, room.stagePolicy());
    if (!main) return;
    const refs = store.references(c);
    if (!refs.length || stageEvidenceFingerprint(refs) !== c.evidenceFingerprint) return;
    const turns = refs.flatMap(ref => room.find(ref.sourceId) ?? []);
    const sources = readSources(room, store, scope, turns);
    if (stageEvidenceFingerprint(sources.map(s => s.ref)) !== c.evidenceFingerprint) return;
    // 人工决定沿用此前已消费的独立复核，同一批来源不再送模型。
    const outcome = assess(room, main, scope, sources, c.ruleId, c.proposedStageId,
      verified || awaitingUser, confirmed, consumed && !awaitingUser);
    if (outcome === "stale") return;
    return { outcome, main, sources };
  }

  private apply(store: MainStageCandidateStore, c: MainStageCandidate, main: Main) {
    const now = this.stamp();
    if (!store.change(c, "approved", "VERIFIED", now)) throw new Error("STAGE_APPROVAL_CONFLICT");
    // 不伪造直聊消息锚。复用账本换阶段、失效旧现场与进入新入口的同一写入路径。
    const entry = main.ledger.setWindowStage({ windowId: main.scope.windowId, dialogueMode: main.mode,
      currentStageId: c.proposedStageId, expectedVersion: c.scope.ledgerVersion, now });
    if (!store.change({ ...c, status: "approved" }, "applied", "VERIFIED", now, entry.stageEntryId))
      throw new Error("STAGE_COMMIT_CONFLICT");
  }

  suggestions(roleId: string, lookup: Lookup, roomId?: string) {
    return this.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const store = new MainStageCandidateStore(storage.business.db, roleId);
      return store.suggestions(roomId).flatMap(c => {
        const room = lookup(c.scope.roomId);
        const checked = this.check(storage, store, room, c, false, false);
        if (!checked) { store.change(c, "stale", "CONTEXT_CHANGED", this.stamp()); return []; }
        if (checked.outcome === "accumulation_unsupported") {
          store.change(c, "rejected", "ROOM_ACCUMULATION_UNSUPPORTED", this.stamp());
          return [];
        }
        const { main, sources } = checked;
        const audience = directAudience(roleId, c.scope.windowId, "scene");
        if (!sources.every(s => experiencePermission(s.ref, audience).mayDisclose)) return [];
        return [{ roleId, roleName: main.name, candidateId: c.candidateId, status: c.status, createdAt: c.createdAt,
          roomId: room.info.roomId, roomName: room.info.name, policyRevision: c.scope.policyRevision,
          currentStageId: c.scope.currentStageId, currentStageTitle: main.title, proposedStageId: c.proposedStageId,
          proposedStageTitle: main.rules.find(r => r.ruleId === c.ruleId)!.targetTitle,
          sources: sources.map(({ turn }) => ({ turnId: turn.turnId, revision: turn.revision, seq: turn.seq,
            speaker: turn.kind === "user" ? "我" : turn.name, summary: turn.content.slice(0, 320) })) }];
      });
    })());
  }

  decide(roleId: string, candidateId: string, action: "approve" | "reject", lookup: Lookup) {
    const result = this.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const store = new MainStageCandidateStore(storage.business.db, roleId);
      const c = store.get(candidateId);
      if (!c) throw new AppError(404, "STAGE_CANDIDATE_NOT_FOUND", "没有找到这条阶段建议");
      if (c.status !== "review_required") return;
      const room = lookup(c.scope.roomId);
      const checked = this.check(storage, store, room, c, false, true);
      if (checked?.outcome === "accumulation_unsupported") {
        store.change(c, "rejected", "ROOM_ACCUMULATION_UNSUPPORTED", this.stamp());
        return;
      }
      if (checked?.outcome !== "apply") { store.change(c, "stale", "CONTEXT_CHANGED", this.stamp()); return; }
      if (action === "reject") store.change(c, "rejected", "USER_REJECTED", this.stamp());
      else {
        if (this.verifier.replyFrozen(roleId, c.scope.windowId))
          throw new AppError(409, "WINDOW_GENERATING", "当前窗口正在生成回复，请稍后再确认");
        this.apply(store, c, checked.main);
      }
      return { candidateId, status: action === "approve" ? "applied" : "rejected" };
    }).immediate());
    if (!result) throw new AppError(409, "STAGE_CANDIDATE_STALE", "这条阶段建议已处理或失效，请刷新后重试");
    return result;
  }

  private pause(roleId: string, room: RoomStore) {
    const rooms = this.paused.get(roleId) ?? new Set();
    rooms.add(room);
    this.paused.set(roleId, rooms);
  }

  hasWork(roleId: string) {
    return [...this.running.values()].some(job => job.roleId === roleId);
  }

  resumeRole(roleId: string) {
    const pending = this.paused.get(roleId);
    if (!pending || !this.active(roleId)) return;
    this.paused.delete(roleId);
    for (const room of pending) this.deliver(room);
  }

  stopRole(roleId: string) {
    for (const job of this.running.values()) if (job.roleId === roleId) {
      this.pause(roleId, job.room);
      job.controller.abort();
    }
  }

  async close() {
    this.closed = true;
    this.paused.clear();
    for (const timer of this.retries.values()) clearTimeout(timer);
    for (const job of this.running.values()) job.controller.abort();
    await Promise.allSettled([...this.running.values()].map(job => job.work));
  }
}
