import type { SummaryCoverage } from "../../domain/room-continuity.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { createHash } from "node:crypto";
import { RoomContinuityStore } from "./room-continuity-store.js";
import { RoomKnowledgeStore } from "./room-knowledge-store.js";
import { isArrangement, publicTurn, type PersonalKnowledgeFrame, type PublicDisclosureFrame } from "../../domain/room-knowledge.js";
import Database from "better-sqlite3";
import type { RoomHistorySearch } from "../../domain/history-search.js";
import { AppError } from "../../domain/errors.js";
import { legacySpeakerCorrections } from "../../domain/message-segments.js";
import { observationHash, projectPublishedObservation, roomSourceHash } from "../../domain/room-observation.js";
import { ROOM_INTERACTION_WINDOW } from "../../domain/room-interaction.js";
import { MAX_SCENE_GOALS } from "../../domain/scene-ledger.js";
import { RoomInteractionStore } from "./room-interaction-store.js";
import type { FactSource, RoomImageAnchor, RoomImageStatus, RoomIndex, RoomPresentationProgress, RoomPublishedSegment, RoomRecallSource, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { roomV3, roomV4, roomV5, roomV6, roomV7, roomV8, roomV9, roomV10, verifyRoomV10,
  verifyRoomV2, verifyRoomV3, verifyRoomV4, verifyRoomV5, verifyRoomV6, verifyRoomV7, verifyRoomV8, verifyRoomV9 } from "./room-schema.js";
import type { MainStageScope, RoomStageDelivery, RoomStagePolicyState, StageEvidencePolicy } from "../../domain/stage-evidence-scope.js";

const schema = `CREATE TABLE IF NOT EXISTS room_scheduler_state(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS group_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, turnId TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_scene_images(assetId TEXT PRIMARY KEY,turnId TEXT NOT NULL,revision INTEGER NOT NULL,layer TEXT NOT NULL,data BLOB NOT NULL,mediaType TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_receipts(key TEXT PRIMARY KEY, operation TEXT NOT NULL);`;

const version = 10;
const published = `json_extract(data,'$.status') IN ('completed','interrupted')
  AND coalesce(json_extract(data,'$.deleted'),0)=0 AND json_extract(data,'$.content')<>''`;
const observable = published + " AND json_extract(data,'$.mobile') IS NULL";
const playerVisible = "coalesce(json_extract(data,'$.audienceSnapshot.playerWitnessed'),1)=1";
const damaged = () => new AppError(503, "ROOM_STORAGE_DAMAGED", "房间数据损坏，请从备份恢复后重试");
type Row = { data: string };

function witnessedByAll(ids: readonly string[]) {
  // 快照可能包含整份账本。只展开一次见证名单，不让每个听众都重新遍历快照。损坏的非数组不能作证。
  if (!ids.length) return "0";
  const list = "CASE WHEN json_type(data,'$.witnesses')='array' THEN json_extract(data,'$.witnesses') END";
  return "(SELECT count(DISTINCT value) FROM json_each(" + list + ") WHERE type='text' AND value IN (" +
    ids.map(() => "?").join(",") + "))=" + ids.length;
}

/** 只暂存命中序号。常用词可能横跨数千条消息，同时保留首尾和少有线索的原件，避免淹没中间一次交接。 */
function distantAnchors(rows: Iterable<{ seq: number; content: string }>, terms: readonly string[]) {
  const hits = [...new Set(terms)].map(term => ({ term, count: 0, first: 0, last: 0 }));
  const initial: number[] = [], recent: number[] = [];
  for (const { seq, content } of rows) {
    // 和应用层的分词、打分保持一致，例如全角编号与半角问句。
    const body = content.normalize("NFKC").toLowerCase();
    let matched = false;
    for (const hit of hits) {
      if (!body.includes(hit.term)) continue;
      matched = true;
      if (!hit.count) hit.first = seq;
      hit.count++;
      hit.last = seq;
    }
    if (!matched) continue;
    if (initial.length < 8) initial.push(seq);
    recent.push(seq);
    if (recent.length > 16) recent.shift();
  }
  const rare = hits.filter(h => h.count).sort((a, b) => a.count - b.count)
    .flatMap(h => [h.first, h.last]);
  return [...new Set([...initial, ...recent.slice(-8), ...rare, ...recent])].slice(0, 24);
}

function parseTurn(row: Row): RoomTurn {
  const turn: RoomTurn = JSON.parse(row.data);
  if (!turn || typeof turn.turnId !== "string" || !Number.isInteger(turn.revision) || !Number.isInteger(turn.seq)
      || !Array.isArray(turn.witnesses) || !Array.isArray(turn.segments) || typeof turn.content !== "string"
      || !["completed", "generating", "failed", "interrupted"].includes(turn.status)) throw damaged();
  return turn;
}

const roomIndexSql = `SELECT r.*, a.avatarId FROM group_rooms r
  LEFT JOIN group_room_avatars a ON a.roomId=r.roomId`;

/** 房名、头像与导演只在全局目录修改。分库离线也允许释放资源引用。 */
export class RoomDirectory {
  constructor(private readonly db: Database.Database) {}
  list() {
    return this.db.prepare(roomIndexSql + " ORDER BY r.createdAt DESC").all() as RoomIndex[];
  }
  get(id: string) {
    const info = this.db.prepare(roomIndexSql + " WHERE r.roomId=?").get(id) as RoomIndex | undefined;
    if (!info) throw new AppError(404, "ROOM_NOT_FOUND", "房间不存在");
    return info;
  }
  add(info: RoomIndex, avatar?: Buffer) {
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO group_rooms(roomId,name,createdAt,directorResourceId,directorModelName)
        VALUES(@roomId,@name,@createdAt,@directorResourceId,@directorModelName)`).run(info);
      if (avatar) this.db.prepare("INSERT INTO group_room_avatars(roomId,avatarId,data) VALUES(?,?,?)")
        .run(info.roomId, info.avatarId, avatar);
    })();
  }
  avatar(id: string, avatarId: string) {
    const row = this.db.prepare("SELECT data FROM group_room_avatars WHERE roomId=? AND avatarId=?")
      .get(id, avatarId) as { data: Buffer } | undefined;
    if (!row) throw new AppError(404, "ROOM_AVATAR_NOT_FOUND", "群头像不存在或已更换");
    return row.data;
  }
  setAvatar(id: string, avatar: { avatarId: string; data: Buffer } | null, revision: number) {
    return this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE group_rooms SET metadataRevision=metadataRevision+1
        WHERE roomId=? AND metadataRevision=?`).run(id, revision);
      if (!result.changes) return undefined;
      if (avatar) this.db.prepare(`INSERT INTO group_room_avatars(roomId,avatarId,data) VALUES(?,?,?)
        ON CONFLICT(roomId) DO UPDATE SET avatarId=excluded.avatarId,data=excluded.data`)
        .run(id, avatar.avatarId, avatar.data);
      else this.db.prepare("DELETE FROM group_room_avatars WHERE roomId=?").run(id);
      return this.get(id);
    })();
  }
  rename(id: string, name: string) {
    return this.db.prepare(`UPDATE group_rooms SET name=?,metadataRevision=metadataRevision+1
      WHERE roomId=? RETURNING roomId,name,metadataRevision`).get(name, id) as Pick<RoomIndex, "roomId" | "name" | "metadataRevision">;
  }
  setDirector(id: string, resourceId: string | null, modelName: string | null, revision: number) {
    const result = this.db.prepare(`UPDATE group_rooms SET directorResourceId=?,directorModelName=?,
      metadataRevision=metadataRevision+1 WHERE roomId=? AND metadataRevision=?`).run(resourceId, modelName, id, revision);
    return result.changes ? this.get(id) : undefined;
  }
}

export class RoomStore {
  readonly db: Database.Database;
  readonly interactions: RoomInteractionStore;
  readonly continuity: RoomContinuityStore;
  readonly knowledge: RoomKnowledgeStore;
  private initialized = false;
  private backfilled = false;
  constructor(path: string, readonly info: RoomIndex, initial?: RoomState, policy: StageEvidencePolicy = "isolated") {
    this.db = new Database(path, { fileMustExist: !initial });
    this.continuity = new RoomContinuityStore(this.db, ref => this.resolveObservation(ref));
    this.knowledge = new RoomKnowledgeStore(this.db, ref => this.resolveObservation(ref));
    this.interactions = new RoomInteractionStore(this.db, info.roomId, ref => this.resolveObservation(ref));
    try {
      const previous = this.db.pragma("user_version", { simple: true }) as number;
      if (previous < 0 || previous > version)
        throw new AppError(503, "ROOM_VERSION_UNSUPPORTED", "当前应用不支持此房间的数据版本");
      const creating = initial && previous === 0 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
      if (creating) {
        this.db.pragma("journal_mode=WAL");
      } else {
        // 先确认基础结构、调度行和末棒可读。既有空库不得套用建库流程。
        this.read();
        this.latest();
        this.db.prepare("SELECT seq,turnId,data FROM group_turns");
        this.db.prepare("SELECT operation FROM room_receipts WHERE key=?");
        if (previous >= 1) this.db.prepare("SELECT assetId,turnId,revision,layer,data,mediaType FROM room_scene_images");
        if (previous >= 2) verifyRoomV2(this.db);
        if (previous >= 3) verifyRoomV3(this.db);
        if (previous >= 4) verifyRoomV4(this.db);
        if (previous >= 5) verifyRoomV5(this.db);
        if (previous >= 6) verifyRoomV6(this.db);
        if (previous >= 7) verifyRoomV7(this.db);
        if (previous >= 8) verifyRoomV8(this.db);
        if (previous >= 9) verifyRoomV9(this.db);
        if (previous >= 10) verifyRoomV10(this.db);
      }
      if (previous < version) this.db.transaction(() => {
        if (previous === 0) this.db.exec(schema);
        if (creating) this.save(initial);
        if (previous === 0) this.correctSpeakers();
        if (previous < 2) this.db.exec(`CREATE TABLE IF NOT EXISTS room_deliveries(
          roleId TEXT NOT NULL, seq INTEGER NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(roleId,seq)) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS room_delivery_turn ON room_deliveries(seq, revision);
          INSERT OR IGNORE INTO room_deliveries(roleId,seq,revision)
            SELECT w.value,t.seq,json_extract(t.data,'$.revision') FROM group_turns t,
              json_each(t.data,'$.witnesses') w WHERE json_extract(t.data,'$.deliveryPending')=1;`);
        if (previous < 3) this.db.exec(roomV3);
        if (previous < 4) {
          this.db.exec(roomV4);
          this.db.prepare("INSERT INTO room_stage_policy(id,policy,updated_at) VALUES(1,?,?)")
            .run(creating ? policy : "isolated", creating ? info.createdAt : new Date().toISOString());
        }
        if (previous < 5) {
          this.db.exec(roomV5);
          if (!creating) this.interactions.refreshActivity(this.recent(), new Date().toISOString());
        }
        if (previous < 6) this.db.exec(roomV6);
        if (previous < 7) this.db.exec(roomV7);
        if (previous < 8) this.db.exec(roomV8);
        if (previous < 9 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='room_mobile_cognition'").get())
          this.db.exec(roomV9);
        if (previous < 10) this.db.exec(roomV10);
        verifyRoomV10(this.db);
        verifyRoomV2(this.db);
        verifyRoomV3(this.db);
        verifyRoomV4(this.db);
        verifyRoomV5(this.db);
        verifyRoomV6(this.db);
        verifyRoomV7(this.db);
        verifyRoomV8(this.db);
        verifyRoomV9(this.db);
        this.db.pragma("user_version = " + version);
      })();
      this.initialized = true;
      this.backfilled = !!creating;
    } catch (error) {
      this.db.close();
      if (error instanceof AppError) throw error;
      if (error instanceof SyntaxError || (error instanceof Database.SqliteError &&
          ["SQLITE_ERROR", "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(error.code))) throw damaged();
      throw error;
    }
  }

  audienceChanged(state: RoomState, kind: "enter" | "leave" | "move" | "reunite" | "restore",
      roleIds: readonly string[], source: string, channels: readonly ("scene" | "phone")[] = ["scene"]) {
    const previous = state.audienceEpoch ?? 0;
    state.audienceEpochs ??= { scene: previous, phone: previous };
    for (const channel of channels) state.audienceEpochs[channel]++;
    const epoch = state.audienceEpoch = (state.audienceEpoch ?? 0) + 1;
    const sequence = this.latest()?.seq ?? 0;
    const save = this.db.prepare("INSERT INTO room_audience_events VALUES(?,?,?,?,?,?,?,?)");
    for (const roleId of roleIds) save.run(roomSourceHash([epoch, roleId]), sequence, epoch, state.boundary?.generation ?? 0,
      kind, roleId, state.spatialState?.assignments[roleId] ?? null, source);
  }
  position(id: string) {
    return this.db.prepare("SELECT public_role publicRole, public_interest publicInterest, visible_style visibleStyle FROM room_public_profiles WHERE role_id=?")
      .get(id) as import("../../domain/room-turn.js").RoomPublicPosition | undefined;
  }
  setPosition(id: string, position: import("../../domain/room-turn.js").RoomPublicPosition) {
    if (!Object.keys(position).length) this.db.prepare("DELETE FROM room_public_profiles WHERE role_id=?").run(id);
    else this.db.prepare("INSERT OR REPLACE INTO room_public_profiles VALUES(?,?,?,?)")
      .run(id,position.publicRole ?? "",position.publicInterest ?? "",position.visibleStyle ?? "");
  }
  changeStamp() {
    return this.db.prepare("SELECT total_changes() || '/' || data_version FROM pragma_data_version").pluck().get() as string;
  }
  /** 只绑定本人可见的原件，不绑定媒体、投递回执或当前棒自己的增量。 */
  sourceRevision(roleId: string, before: number) {
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq<? AND ${observable}
      AND ${witnessedByAll([roleId])} ORDER BY seq`).iterate(before, roleId) as Iterable<Row>;
    const hash = createHash("sha256");
    for (const t of this.observations(rows)) {
      const seat = t.seatSnapshot?.roleId === roleId ? t.seatSnapshot : undefined;
      hash.update(roomSourceHash([observationHash(t), t.before, t.afterLedger,
        seat?.summary, seat?.summaryEpoch, seat?.summaryWitnessIds, seat?.summarizedThrough]));
    }
    return hash.digest("hex");
  }

  stagePolicy(): RoomStagePolicyState {
    const state = this.db.prepare("SELECT policy,revision,updated_at AS updatedAt FROM room_stage_policy WHERE id=1")
      .get() as RoomStagePolicyState | undefined;
    if (!state) throw damaged();
    return state;
  }

  setStagePolicy(policy: StageEvidencePolicy, expectedRevision: number, now: string) {
    return this.db.transaction(() => {
      if (!this.db.prepare(`UPDATE room_stage_policy SET policy=?,revision=revision+1,updated_at=?
        WHERE id=1 AND revision=?`).run(policy, now, expectedRevision).changes)
        throw new AppError(409, "ROOM_STAGE_POLICY_CONFLICT", "主线阶段证物策略已更新，请重新核对", this.stagePolicy());
      // 在途权限只收紧。降档后再升级也不能恢复原来的自动提交权限。
      this.db.prepare(`UPDATE room_stage_evidence_outbox SET
        policy=CASE WHEN ?='allow_main_auto_apply' THEN policy ELSE ? END, policy_revision=?,updated_at=?
        WHERE status='pending' AND policy<>'isolated'`).run(policy, policy, expectedRevision + 1, now);
      return this.stagePolicy();
    }).immediate();
  }

  enqueueStageEvidence(turn: RoomTurn, scope: MainStageScope, now: string) {
    this.db.prepare(`INSERT INTO room_stage_evidence_outbox
      SELECT ?,?,?,?, ?,?,'pending',?,? FROM room_deliveries WHERE roleId=? AND seq=? AND revision=?
      ON CONFLICT(turn_id,revision,role_id) DO NOTHING`)
      .run(turn.turnId, turn.revision, scope.roleId, scope.policy, scope.policyRevision, JSON.stringify(scope), now, now,
        scope.roleId, turn.seq, turn.revision);
  }

  private stageDeliveries(where: string, ...args: (string | number)[]): RoomStageDelivery[] {
    const rows = this.db.prepare(`SELECT turn_id AS turnId, revision, role_id AS roleId, policy,
      policy_revision AS policyRevision, scope_json AS frozen FROM room_stage_evidence_outbox o WHERE ${where}`)
      .all(...args) as (Omit<RoomStageDelivery, "scope"> & { frozen: string })[];
    return rows.map(({ frozen, ...item }) => {
      const scope: MainStageScope = JSON.parse(frozen);
      if (scope?.roleId !== item.roleId || scope.roomId !== this.info.roomId || scope.target !== "main" ||
          !scope.windowId || !scope.stageEntryId || !Number.isSafeInteger(scope.policyRevision) ||
          scope.policyRevision > item.policyRevision || scope.policy === "isolated" ||
          (scope.policy !== "allow_main_auto_apply" && item.policy === "allow_main_auto_apply")) throw damaged();
      return { ...item, scope };
    });
  }

  stageDelivery(turnId: string, revision: number, roleId: string) {
    return this.stageDeliveries("turn_id=? AND revision=? AND role_id=? AND status<>'cancelled'", turnId, revision, roleId)[0];
  }

  pendingStageDeliveries() {
    // 每个角色只取队首，暂停角色的积压不能占满其他见证者的投递名额。
    return this.stageDeliveries(`status='pending' AND NOT EXISTS
      (SELECT 1 FROM room_deliveries d WHERE d.roleId=o.role_id)
      AND (turn_id,revision,role_id) IN (
        SELECT turn_id,revision,role_id FROM (
          SELECT turn_id,revision,role_id,row_number() OVER (PARTITION BY role_id ORDER BY created_at,turn_id) AS n
          FROM room_stage_evidence_outbox WHERE status='pending'
        ) WHERE n=1
      ) ORDER BY created_at,turn_id`);
  }

  /** 只读来源之后、本人见证的玩家更正。尚未封存的新话可以否定旧证，不可充当正证。 */
  *stageCorrections(roleId: string, after: number) {
    const rows = this.db.prepare(`SELECT data FROM group_turns t WHERE seq>? AND json_extract(data,'$.kind')='user' AND ${playerVisible}
      AND coalesce(json_extract(data,'$.deleted'),0)=0 AND EXISTS
        (SELECT 1 FROM json_each(t.data,'$.witnesses') WHERE value=?)
      ORDER BY seq`).iterate(after, roleId) as Iterable<Row>;
    for (const row of rows) yield parseTurn(row);
  }

  finishStageDelivery(item: RoomStageDelivery, now: string, cancelled = false) {
    this.db.prepare(`UPDATE room_stage_evidence_outbox SET status=?,updated_at=?
      WHERE turn_id=? AND revision=? AND role_id=? AND status='pending'`)
      .run(cancelled ? "cancelled" : "delivered", now, item.turnId, item.revision, item.roleId);
  }

  appendUnit(unit: RoomPublishedSegment) {
    if (unit.roomId !== this.info.roomId) throw damaged();
    this.db.prepare("INSERT INTO room_published_units VALUES(?,?,?,?,?)")
      .run(unit.turnId, unit.revision, unit.ordinal, unit.segmentId, JSON.stringify(unit));
  }
  published(turn: RoomTurn): RoomPublishedSegment[] {
    const rows = this.db.prepare("SELECT ordinal,segment_id,data FROM room_published_units WHERE turn_id=? AND revision=? ORDER BY ordinal")
      .all(turn.turnId, turn.revision) as (Row & { ordinal: number; segment_id: string })[];
    try {
      const units: RoomPublishedSegment[] = rows.map(row => JSON.parse(row.data));
      return units.every((u, i) => u?.ordinal === rows[i]!.ordinal && u.segmentId === rows[i]!.segment_id) ? units : [];
    } catch { return []; }
  }
  private observation(turn: RoomTurn) {
    return projectPublishedObservation(turn, turn.status === "interrupted" ? this.published(turn) : [], this.info.roomId);
  }
  resolveObservation(ref: Pick<RoomTurn, "turnId" | "revision">) {
    const turn = this.find(ref.turnId);
    if (turn && turn.revision === ref.revision && !turn.mobile) return this.observation(turn);
  }
  private *observations(rows: Iterable<Row>, limit = Infinity) {
    for (const row of rows) {
      if (limit <= 0) return;
      const item = this.observation(parseTurn(row));
      if (item) { limit--; yield item; }
    }
  }
  indexObservation(turn: RoomTurn) {
    if (turn.mobile || turn.deleted) return;
    const item = this.observation(turn);
    if (!item) return;
    const save = this.db.prepare("INSERT OR IGNORE INTO room_observation_index VALUES(?,?,?,?,?,?,?,?,?)");
    const scope = turn.audienceSnapshot?.scopeKey ?? roomSourceHash([turn.channel ?? "scene", turn.witnesses]);
    const hash = observationHash(item);
    if (item.status === "completed") save.run(turn.turnId, turn.revision, 0, turn.seq, "completed", 0, turn.content.length, hash, scope);
    else for (const [ordinal, unit] of turn.segments.entries()) {
      if (item.segments.some(s => s.segmentId === unit.segmentId))
        save.run(turn.turnId, turn.revision, ordinal, turn.seq, unit.kind === "speech" ? "utterance" : "visible_action",
          unit.startOffset!, unit.endOffset!, hash, scope);
    }
    this.knowledge.record(item);
    this.continuity.record(item);
    return item;
  }
  /** 升级事务只建表。首次认知读取按序分批修补缺失的旧版索引，始终以原件而非缓存为准。 */
  private ensureKnowledge() {
    if (this.backfilled) return;
    let after = 0;
    const batch = this.db.prepare(`SELECT seq,data FROM group_turns t WHERE seq>? AND ${observable}
      AND (NOT EXISTS (SELECT 1 FROM room_observation_index i WHERE i.turn_id=t.turnId
        AND i.revision=json_extract(t.data,'$.revision')) OR NOT EXISTS (
        SELECT 1 FROM room_continuity_index c WHERE c.seq=t.seq)) ORDER BY seq LIMIT 128`);
    for (;;) {
      const rows = batch.all(after) as (Row & { seq: number })[];
      if (!rows.length) break;
      this.db.transaction(() => { for (const row of rows) this.indexObservation(parseTurn(row)); })();
      after = rows.at(-1)!.seq;
    }
    this.backfilled = true;
  }
  pulses(audience: readonly string[]) {
    this.ensureKnowledge();
    return this.continuity.pulses(audience);
  }
  personalHistory(roleId: string, before: number, limit = 80): PersonalKnowledgeFrame {
    this.ensureKnowledge();
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq<? AND ${observable}
      AND ${witnessedByAll([roleId])} ORDER BY seq DESC`).iterate(before, roleId) as Iterable<Row>;
    const history = [...this.observations(rows, limit)].reverse().map(t => publicTurn(t, [roleId], t.audienceSnapshot?.audienceEpoch ?? 0));
    return this.knowledge.frame(roleId, before, history);
  }
  /** 仅供个人判断回查远期的已索引原件。来源指纹与本人见证都通过才交给宿主守卫。 */
  personalEarlierLine(roleId: string, before: number, ref: FactSource) {
    const turn = this.resolveObservation(ref);
    if (!turn || turn.seq >= before || !turn.witnesses.includes(roleId) || observationHash(turn) !== ref.sourceHash) return;
    return publicTurn(turn, [roleId], turn.audienceSnapshot?.audienceEpoch ?? 0);
  }
  publicHistory(roleId: string, audience: readonly string[], before: number, limit = 80,
      epoch = this.read().audienceEpoch ?? 0): PublicDisclosureFrame {
    if (!audience.includes(roleId)) return { kind: "public", audience, history: [], facts: [] };
    this.ensureKnowledge();
    const history = this.actorHistory(roleId, before, limit, audience).map(t => publicTurn(t, audience, epoch, roleId));
    const { facts } = this.knowledge.frame(roleId, before, history, audience);
    return { kind: "public", audience, history, facts };
  }
  progress(client: string, position: RoomPresentationProgress, now: string) {
    this.db.prepare(`INSERT INTO room_presentation_acks VALUES(?,?,?,?,?)
      ON CONFLICT(client_id,turn_id,revision) DO UPDATE SET
        through_ordinal=excluded.through_ordinal,updated_at=excluded.updated_at
      WHERE through_ordinal<excluded.through_ordinal`)
      .run(client, position.turnId, position.revision, position.throughOrdinal, now);
  }
  stageEffect(turn: RoomTurn, operationId: string, data: unknown) {
    this.db.prepare("INSERT OR IGNORE INTO room_effect_candidates VALUES(?,?,?,?)")
      .run(turn.turnId, turn.revision, operationId, JSON.stringify(data));
  }
  clearEffects(turn: RoomTurn) {
    this.db.prepare("DELETE FROM room_effect_candidates WHERE turn_id=? AND revision=?").run(turn.turnId, turn.revision);
  }
  invalidate(turn: RoomTurn, now: string) {
    this.knowledge.invalidate(turn);
    this.continuity.invalidate(turn);
    this.interactions.invalidate(turn, this.recent(turn.seq, ROOM_INTERACTION_WINDOW, true), now);
    this.db.prepare(`UPDATE room_stage_evidence_outbox SET status='cancelled',updated_at=?
      WHERE turn_id=? AND revision=?`).run(now, turn.turnId, turn.revision);
    this.clearEffects(turn);
    for (const table of ["room_published_units", "room_presentation_acks", "room_observation_index"])
      this.db.prepare(`DELETE FROM ${table} WHERE turn_id=? AND revision=?`).run(turn.turnId, turn.revision);
    this.db.prepare(`UPDATE room_image_jobs SET status='discarded',updated_at=?
      WHERE turn_id=? AND revision=? AND status IN ('queued','generating','succeeded')`).run(now, turn.turnId, turn.revision);
  }
  queueImage(jobId: string, anchor: RoomImageAnchor, now: string) {
    if (anchor.roomId !== this.info.roomId) throw damaged();
    this.db.prepare(`INSERT INTO room_image_jobs VALUES(?,?,?,?,?,'queued',0,?,?)`)
      .run(jobId, anchor.turnId, anchor.revision, anchor.layer, anchor.inputHash, now, now);
  }
  transitionImage(jobId: string, anchor: RoomImageAnchor, status: Exclude<RoomImageStatus, "queued">, now: string) {
    return anchor.roomId === this.info.roomId && this.db.prepare(`UPDATE room_image_jobs
      SET status=?,updated_at=?,attempt=attempt+? WHERE job_id=? AND turn_id=? AND revision=? AND layer=? AND input_hash=?
      AND status=?`).run(status, now, Number(status === "generating"), jobId, anchor.turnId, anchor.revision,
        anchor.layer, anchor.inputHash, status === "generating" ? "queued" : "generating").changes === 1;
  }
  imageJob(turn: Pick<RoomTurn, "turnId" | "revision">) {
    return this.db.prepare(`SELECT layer,status FROM room_image_jobs
      WHERE turn_id=? AND revision=? ORDER BY rowid DESC LIMIT 1`).get(turn.turnId, turn.revision) as
      { layer: RoomImageAnchor["layer"]; status: RoomImageStatus } | undefined;
  }
  abandonImages(now: string) {
    // 上游可能已经计费。重启后允许玩家手动重试，不能自动重复发单。
    return this.db.prepare("UPDATE room_image_jobs SET status='failed',updated_at=? WHERE status IN ('queued','generating')").run(now).changes;
  }
  sceneAsset(assetId: string) {
    return this.db.prepare(`SELECT i.data,i.mediaType FROM room_scene_images i
      JOIN group_turns t ON t.turnId=i.turnId
      WHERE i.assetId=? AND i.revision=json_extract(t.data,'$.revision')
        AND coalesce(json_extract(t.data,'$.audienceSnapshot.playerWitnessed'),1)=1
        AND coalesce(json_extract(t.data,'$.deleted'),0)=0 AND json_extract(t.data,'$.scene.assetId')=i.assetId`).get(assetId) as {
      data: Buffer;
      mediaType: string;
    } | undefined;
  }
  operation(key: string) {
    return this.db.prepare("SELECT operation FROM room_receipts WHERE key=?").get(key) as {operation: string} | undefined;
  }
  record(key: string, operation: string) {
    this.db.prepare("INSERT INTO room_receipts VALUES(?,?)").run(key, operation);
  }

  private correctSpeakers() {
    for (const turn of this.turns()) {
      if (turn.kind !== "role" || !/[“「『]/u.test(turn.content)) continue;
      const changes = legacySpeakerCorrections(turn.content, "story", turn.name, turn.segments);
      for (const { index, ...correction } of changes) {
        const segment = turn.segments[index]!;
        Object.assign(segment, correction);
        delete segment.voice;
      }
      if (changes.length) this.update(turn);
    }
  }

  read(): RoomState {
    const row = this.db.prepare("SELECT data FROM room_scheduler_state WHERE id=1").get() as Row | undefined;
    if (!row) throw damaged();
    const state: RoomState & { memoryGrants?: unknown } = JSON.parse(row.data);
    if (!state || !Array.isArray(state.seats) || state.seats.some(s => !s || typeof s.roleId !== "string")
        || !Number.isInteger(state.version) || typeof state.ready !== "boolean") throw damaged();
    // 旧房间的单聊手选引用不再参与调度，下次正常保存时一并移除。
    delete state.memoryGrants;
    return state;
  }
  save(state: RoomState) {
    // 导演可能持有较早的媒体版本。调度状态回写不允许将其回退。
    this.db.prepare(`INSERT INTO room_scheduler_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=
      CASE WHEN json_extract(data,'$.mediaVersion') > coalesce(json_extract(excluded.data,'$.mediaVersion'),0)
        THEN json_set(excluded.data,'$.mediaVersion',json_extract(data,'$.mediaVersion')) ELSE excluded.data END`)
      .run(JSON.stringify(state));
  }
  private turns(): RoomTurn[] {
    return (this.db.prepare("SELECT data FROM group_turns ORDER BY seq").all() as Row[]).map(parseTurn);
  }
  /** 仅供玩家回看。主动把原稿与 RoomTurn 分开，避免被发言、检索和记忆复用。 */
  playerPage(before = Number.MAX_SAFE_INTEGER, limit = 40, search?: RoomHistorySearch) {
    // 与玩家回看使用同一份原稿，排除已删除、生成中和不可见的发言。
    const where = search ? `
      AND coalesce(json_extract(data,'$.deleted'), 0) = 0
      AND (json_extract(data,'$.status')='completed' OR
        (json_extract(data,'$.status')='interrupted' AND json_array_length(data,'$.segments')>0))
      AND (? IS NULL OR coalesce(json_extract(data,'$.channel'),'scene')=?)
      AND (? IS NULL OR coalesce('role:'||json_extract(data,'$.speakerRoleId'),json_extract(data,'$.kind'))=?)
      AND (? IS NULL OR (json_extract(data,'$.createdAt')>=? AND json_extract(data,'$.createdAt')<?))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) term
        WHERE instr(lower(coalesce(nullif(original_text,''),json_extract(data,'$.content'))),term.value)=0)` : '';
    const params = search ? [search.channel ?? null, search.channel ?? null, search.speaker ?? null, search.speaker ?? null,
      search.day?.[0] ?? null, search.day?.[0] ?? null, search.day?.[1] ?? null, JSON.stringify(search.query)] : [];
    const rows = this.db.prepare(`SELECT seq,turnId,data,original_text AS original FROM group_turns
      LEFT JOIN room_player_inputs ON turn_id=turnId WHERE seq<? AND ${playerVisible} ${where} ORDER BY seq DESC LIMIT ?`)
      .all(before, ...params, limit + 1) as Array<Row & {seq: number; turnId: string; original: string | null}>;
    const nextBefore = rows.length > limit ? rows[limit - 1]!.seq : null;
    const originals = new Map(rows.flatMap(row => row.original ? [[row.turnId, row.original] as const] : []));
    return { nextBefore, originals, turns: rows.slice(0, limit).reverse().map(parseTurn) };
  }
  /** 激活回执属于已完成的现场棒。撤回、重演和中断都不推进公共书的轮次。 */
  environmentUsageBefore(before = Number.MAX_SAFE_INTEGER) {
    const raw = this.db.prepare(`SELECT json_extract(data,'$.environmentUsage') FROM group_turns
      WHERE seq<? AND ${observable} AND ${playerVisible} AND json_extract(data,'$.status')='completed'
      AND json_extract(data,'$.kind')='role' AND coalesce(json_extract(data,'$.channel'),'scene')='scene'
      ORDER BY seq DESC LIMIT 1`).pluck().get(before);
    return typeof raw === "string" ? JSON.parse(raw) as RoomTurn["environmentUsage"] : undefined;
  }
  recent(before = Number.MAX_SAFE_INTEGER, limit = ROOM_INTERACTION_WINDOW, desktopOnly = false) {
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq<? AND ${desktopOnly ? observable : published} AND ${playerVisible}
      ORDER BY seq DESC`).iterate(before) as Iterable<Row>;
    return [...this.observations(rows, limit)].reverse();
  }
  /** 插入多次预点名后，先前的单人指名可能已在接话窗口以外。只承认正式答复了这一版的当前发言。 */
  tookCall(player: RoomTurn, roleId: string) {
    // 本人确实接过点名即可停止自动重派。未答子问题仍由 openFor 单独保留，不因点名完成而销账。
    return !!this.db.prepare(`SELECT 1 FROM group_turns WHERE seq>?
      AND json_extract(data,'$.speakerRoleId')=? AND json_extract(data,'$.replyToTurnId')=?
      AND coalesce(json_extract(data,'$.replyToRevision'),1)=?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      LIMIT 1`).get(player.seq, roleId, player.turnId, player.revision);
  }
  answeredCall(player: RoomTurn, roleId: string) {
    return this.tookCall(player, roleId) && !this.interactions.hasUnresolved(player, roleId);
  }
  // 发言和阶段复核只看最近的共同见证。即使摘要连续失败，也不会把全部旧记录加载到内存。
  actorHistory(roleId: string, before: number, limit = 12, audience: readonly string[] = []) {
    return this.witnessedTurns(roleId, audience, 0, before, limit, "DESC").reverse();
  }
  // 摘要从旧游标向后赶进度，不能跳过长期旁听或摘要失败时积压的共同经历。
  summaryBatch(roleId: string, audience: readonly string[], after: number, before: number, limit: number) {
    return this.witnessedTurns(roleId, audience, after, before, limit, "ASC");
  }
  /** 与历史投影完全一致的授权流。校验旧前缀，避免改版或见证变化后沿用失效摘要。 */
  private coverageHash(roleId: string, audience: readonly string[], through: number) {
    const ids = [...new Set([roleId,...audience])];
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq<=? AND ${observable}
      AND ${playerVisible} AND ${witnessedByAll(ids)} ORDER BY seq`).iterate(through,...ids) as Iterable<Row>;
    const hash = createHash("sha256");
    for (const t of this.observations(rows)) hash.update(observationHash(t));
    return hash.digest("hex");
  }

  summaryFor(roleId: string, audience: string[], epoch: number): SummaryCoverage {
    const scopeKey = roomSourceHash([epoch,[...audience].sort()]);
    const row = this.db.prepare(`SELECT through_seq through, summary, source_hash sourceHash, witness_ids ids
      FROM room_summary_checkpoints WHERE role_id=? AND scope_key=? AND audience_epoch=?`)
      .get(roleId,scopeKey,epoch) as { through:number; summary:string; sourceHash:string; ids:string } | undefined;
    const base = { roleId,scopeKey,epoch,witnessIds:[...audience] };
    if (row && audience.includes(roleId) && sharedWith(JSON.parse(row.ids),audience) &&
        sharedWith(audience,JSON.parse(row.ids)) && row.sourceHash === this.coverageHash(roleId,audience,row.through))
      return {...base,through:row.through,summary:row.summary,sourceHash:row.sourceHash};
    return {...base,through:0,summary:"",sourceHash:""};
  }

  prepareSummary(roleId: string, audience: string[], limit = 60) {
    const state = this.read();
    const seat = state.seats.find(s => s.roleId === roleId && s.present);
    if (!seat || !audience.includes(roleId)) return;
    const epoch = state.audienceEpoch ?? 0;
    const previous = this.summaryFor(roleId,audience,epoch);
    const turns = this.summaryBatch(roleId,audience,previous.through,Number.MAX_SAFE_INTEGER,limit);
    const roleHash = roomSourceHash([seat,state.channel,state.channelOnly,state.spatialState]);
    return { previous,roleHash,turns };
  }

  summaryCurrent(job: NonNullable<ReturnType<RoomStore["prepareSummary"]>>, count = job.turns.length) {
    const { previous:p } = job;
    const current = this.prepareSummary(p.roleId,p.witnessIds,count);
    return !!current && current.roleHash === job.roleHash && roomSourceHash(current.previous) === roomSourceHash(p) &&
      current.turns.length === count && current.turns.every((t,i) => observationHash(t) === observationHash(job.turns[i]!));
  }

  commitSummary(job: NonNullable<ReturnType<RoomStore["prepareSummary"]>>, count: number, text: string) {
    if (!text.trim() || !Number.isSafeInteger(count) || count < 1 || count > job.turns.length) return false;
    return this.db.transaction(() => {
      const { previous:p } = job;
      if (!this.summaryCurrent(job,count)) return false;
      const through = job.turns[count-1]!.seq;
      const hash = this.coverageHash(p.roleId,p.witnessIds,through);
      // 旧前缀损坏时从头覆盖。读比较和写都持有同一 IMMEDIATE 事务。
      this.db.prepare(`INSERT OR REPLACE INTO room_summary_checkpoints VALUES(?,?,?,?,?,?,?)`)
        .run(p.roleId,p.scopeKey,through,text.trim(),hash,JSON.stringify(p.witnessIds),p.epoch);
      return true;
    }).immediate();
  }

  private witnessedTurns(roleId: string, audience: readonly string[], after: number, before: number,
      limit: number, direction: "ASC" | "DESC") {
    const ids = [...new Set([roleId, ...audience])];
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq>? AND seq<? AND ${observable}
      AND ${playerVisible} AND ${witnessedByAll(ids)} ORDER BY seq ${direction}`).iterate(after, before, ...ids) as Iterable<Row>;
    return [...this.observations(rows, limit)];
  }
  hasEarlierSpeech(roleId: string, audience: readonly string[], before: number) {
    const ids = [...new Set([roleId, ...audience])];
    return !!this.db.prepare(`SELECT 1 FROM group_turns WHERE seq<? AND json_extract(data,'$.speakerRoleId')=?
      AND ${observable} AND ${playerVisible} AND json_extract(data,'$.status')='completed'
      AND ${witnessedByAll(ids)} ORDER BY seq DESC LIMIT 1`).get(before, roleId, ...ids);
  }
  /** 角色只能直接接续最近八条有效原件。按提议的序号一次取回本人原件及这个窗口内同版、共同见证的直接答复。 */
  proposalTurns(roleId: string, before: number, audience: readonly string[], sequences: readonly number[]): RoomTurn[] {
    const ids = [...new Set(audience)];
    const wanted = [...new Set(sequences.filter(seq => Number.isSafeInteger(seq) && seq > 0 && seq < before))]
      .slice(0, MAX_SCENE_GOALS);
    if (!ids.includes(roleId) || !wanted.length) return [];
    const sources = this.db.prepare(`SELECT data FROM group_turns WHERE seq IN (SELECT value FROM json_each(?))
      AND ${observable} AND ${playerVisible} AND ${witnessedByAll(ids)} AND json_extract(data,'$.speakerRoleId')=?`)
      .iterate(JSON.stringify(wanted), ...ids, roleId) as Iterable<Row>;
    const epoch = this.read().audienceEpoch ?? 0;
    const found = new Map<number, RoomTurn>();
    const include = (t: RoomTurn) => {
      const { afterLedger, before, ...rest } = publicTurn(t, ids, epoch);
      found.set(t.seq, { ...rest, ...(before && { before: { present: before.present, cast: before.cast ?? [], background: null } }) });
    };
    for (const source of this.observations(sources)) {
      include(source);
      const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq>? AND seq<? AND ${observable}
        AND ${playerVisible} ORDER BY seq`).iterate(source.seq, before) as Iterable<Row>;
      let shared = 0;
      for (const t of this.observations(rows, 2 * ROOM_INTERACTION_WINDOW)) {
        if (!ids.every(id => t.witnesses.includes(id))) continue;
        if (++shared > ROOM_INTERACTION_WINDOW) break;
        if (t.kind === "role" && t.replyToTurnId === source.turnId && (t.replyToRevision ?? 1) === source.revision) include(t);
      }
    }
    return [...found.values()].sort((a, b) => a.seq - b.seq);
  }
  /** 先按本次听众过滤再计条数，离席期间的谈话不挤占回看窗口。只读现行版本，不建立第二份记忆。 */
  earlierSharedLines(before: number, audience: readonly string[], distantTerms?: readonly string[]): RoomRecallSource[] {
    const ids = [...new Set(audience)];
    if (!ids.length || before <= 1) return [];
    const select = `SELECT data FROM group_turns WHERE seq<? AND ${observable} AND ${playerVisible} AND ${witnessedByAll(ids)}`;
    const read = (until: number, order: "ASC" | "DESC", limit: number, near?: number[]) => {
      const rows = this.db.prepare(select + (near ? " AND seq IN (SELECT value FROM json_each(?))" : "") + " ORDER BY seq " + order)
        .iterate(until, ...ids, ...(near ? [JSON.stringify(near)] : [])) as Iterable<Row>;
      return this.observations(rows, limit);
    };
    const rows = [...read(before, "DESC", 512)];
    const first = rows.at(-1)?.seq;
    if (distantTerms?.length && rows.length === 512 && first && first > 1) {
      const hits = distantAnchors(read(first, "ASC", Infinity), distantTerms);
      const near = hits.flatMap(seq => Array.from({ length: ROOM_INTERACTION_WINDOW + 1 }, (_, i) => seq + i));
      if (near.length) rows.push(...read(first, "DESC", Infinity, near));
    }
    const epoch = this.read().audienceEpoch ?? 0;
    return rows.reverse().map(t => ({
      seq: t.seq, turnId: t.turnId, revision: t.revision, channel: t.channel ?? "scene", kind: t.kind,
      name: t.name, content: t.content, replyToTurnId: t.replyToTurnId ?? null, replyToRevision: t.replyToRevision ?? 1,
      ...(t.publicationKind && { publicationKind: t.publicationKind }),
      ...((!t.audienceSnapshot || t.audienceSnapshot.audienceEpoch !== epoch) && isArrangement(t.content) && { historicalAgreement: true }),
      startsScene: t.boundary?.sourceTurnId === t.turnId && t.boundary.sourceRevision === t.revision ? 1 : 0,
      includesOtherSpeaker: t.segments.some(s => s.otherSpeaker) ? 1 : 0,
    }));
  }
  find(turnId: string) {
    const row = this.db.prepare("SELECT data FROM group_turns WHERE turnId=?").get(turnId) as Row | undefined;
    return row && parseTurn(row);
  }
  /** 生成中的临时棒尚未写入当前场记，不能用它为离席时的状态背书。 */
  latestSceneSource(): RoomTurn | undefined {
    const row = this.db.prepare(`SELECT data FROM group_turns WHERE json_extract(data,'$.status')='completed'
      AND coalesce(json_extract(data,'$.deleted'),0)=0 AND coalesce(json_extract(data,'$.channel'),'scene')='scene'
      ORDER BY seq DESC LIMIT 1`).get() as Row | undefined;
    return row && parseTurn(row);
  }
  latest(): RoomTurn | undefined {
    const row = this.db.prepare("SELECT data FROM group_turns ORDER BY seq DESC LIMIT 1").get() as Row | undefined;
    return row && parseTurn(row);
  }
  update(turn: RoomTurn) {
    this.db.prepare("UPDATE group_turns SET data=? WHERE turnId=?").run(JSON.stringify(turn), turn.turnId);
    if (this.initialized && !turn.mobile && !turn.deleted && (turn.status === "completed" || turn.status === "interrupted")) {
      if (!this.db.prepare("SELECT 1 FROM room_observation_index WHERE turn_id=? AND revision=? LIMIT 1").get(turn.turnId, turn.revision))
        this.indexObservation(turn);
      else if (turn.status === "completed") this.continuity.record(turn);
    }
    if (turn.deleted && turn.kind === "user") this.db.prepare("DELETE FROM room_player_inputs WHERE turn_id=?").run(turn.turnId);
  }
  insert(turn: RoomTurn, original?: string) {
    turn.seq = Number(this.db.prepare("INSERT INTO group_turns(turnId,data) VALUES(?, '')").run(turn.turnId).lastInsertRowid);
    this.update(turn);
    if (turn.kind === "user" && original) this.db.prepare("INSERT INTO room_player_inputs VALUES(?,?)").run(turn.turnId, original);
  }

  // 与封存同一事务。每位见证者独立推进，重启后只补投未确认项。
  enqueue(turn: RoomTurn) {
    // V2、玩家棒和中断投递没有完整经历候选。任何候选都不能扩大在场范围。
    const candidate = turn.status === "completed" ? this.db.prepare(`SELECT data FROM room_effect_candidates
      WHERE turn_id=? AND revision=? AND operation_id='deliver'`).get(turn.turnId, turn.revision) as Row | undefined : undefined;
    const witnesses: string[] = candidate ? JSON.parse(candidate.data).witnesses : turn.witnesses;
    const insert = this.db.prepare("INSERT OR IGNORE INTO room_deliveries VALUES(?,?,?)");
    for (const roleId of turn.witnesses) if (witnesses.includes(roleId)) insert.run(roleId, turn.seq, turn.revision);
  }
  pendingRoles() {
    return this.db.prepare("SELECT DISTINCT roleId FROM room_deliveries").pluck().all() as string[];
  }
  pending(roleId: string) {
    const rows = this.db.prepare(`SELECT d.seq,d.revision,t.data FROM room_deliveries d
      LEFT JOIN group_turns t ON t.seq=d.seq WHERE d.roleId=? ORDER BY d.seq LIMIT 32`)
      .all(roleId) as Array<{ seq: number; revision: number; data: string | null }>;
    return rows.map(row => {
      const turn = row.data ? parseTurn({ data: row.data }) : undefined;
      return { seq: row.seq, revision: row.revision,
        turn: turn?.seq === row.seq && turn.revision === row.revision && turn.sealed && turn.deliveryPending &&
          !turn.deleted && (turn.status === "completed" || (turn.status === "interrupted" && turn.segments.length > 0)) &&
          turn.witnesses.includes(roleId) ? this.observation(turn) : undefined };
    });
  }
  acknowledge(roleId: string, seq: number, revision: number) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM room_deliveries WHERE roleId=? AND seq=? AND revision=?").run(roleId, seq, revision);
      if (this.db.prepare("SELECT 1 FROM room_deliveries WHERE seq=? AND revision=?").get(seq, revision)) return;
      const row = this.db.prepare("SELECT data FROM group_turns WHERE seq=?").get(seq) as Row | undefined;
      const turn = row && parseTurn(row);
      if (turn?.revision === revision && turn.deliveryPending) {
        turn.deliveryPending = false;
        this.update(turn);
      }
    })();
  }
}
