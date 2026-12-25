import Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { legacySpeakerCorrections } from "../../domain/message-segments.js";
import { ROOM_INTERACTION_WINDOW } from "../../domain/room-interaction.js";
import { RoomInteractionStore } from "./room-interaction-store.js";
import type { RoomImageAnchor, RoomImageStatus, RoomIndex, RoomPresentationProgress, RoomPublishedSegment, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { roomV3, roomV4, roomV5, verifyRoomV2, verifyRoomV3, verifyRoomV4, verifyRoomV5 } from "./room-schema.js";
import type { MainStageScope, RoomStageDelivery, RoomStagePolicyState, StageEvidencePolicy } from "../../domain/stage-evidence-scope.js";

const schema = `CREATE TABLE IF NOT EXISTS room_scheduler_state(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS group_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, turnId TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_scene_images(assetId TEXT PRIMARY KEY,turnId TEXT NOT NULL,revision INTEGER NOT NULL,layer TEXT NOT NULL,data BLOB NOT NULL,mediaType TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_receipts(key TEXT PRIMARY KEY, operation TEXT NOT NULL);`;

const version = 5;
const damaged = () => new AppError(503, "ROOM_STORAGE_DAMAGED", "房间数据损坏，请从备份恢复后重试");
type Row = { data: string };

function parseTurn(row: Row): RoomTurn {
  const turn: RoomTurn = JSON.parse(row.data);
  if (!turn || typeof turn.turnId !== "string" || !Number.isInteger(turn.revision) || !Number.isInteger(turn.seq)
      || !Array.isArray(turn.witnesses) || !Array.isArray(turn.segments) || typeof turn.content !== "string"
      || !["completed", "generating", "failed", "interrupted"].includes(turn.status)) throw damaged();
  return turn;
}

/** 房名与导演只在全局目录修改。分库离线也允许释放资源引用。 */
export class RoomDirectory {
  constructor(private readonly db: Database.Database) {}
  list() {
    return this.db.prepare("SELECT * FROM group_rooms ORDER BY createdAt DESC").all() as RoomIndex[];
  }
  get(id: string) {
    const info = this.db.prepare("SELECT * FROM group_rooms WHERE roomId=?").get(id) as RoomIndex | undefined;
    if (!info) throw new AppError(404, "ROOM_NOT_FOUND", "房间不存在");
    return info;
  }
  add(info: RoomIndex) {
    this.db.prepare(`INSERT INTO group_rooms(roomId,name,createdAt,directorResourceId,directorModelName)
      VALUES(@roomId,@name,@createdAt,@directorResourceId,@directorModelName)`).run(info);
  }
  rename(id: string, name: string) {
    return this.db.prepare(`UPDATE group_rooms SET name=?,metadataRevision=metadataRevision+1
      WHERE roomId=? RETURNING roomId,name,metadataRevision`).get(name, id) as Pick<RoomIndex, "roomId" | "name" | "metadataRevision">;
  }
  setDirector(id: string, resourceId: string | null, modelName: string | null, revision: number) {
    return this.db.prepare(`UPDATE group_rooms SET directorResourceId=?,directorModelName=?,
      metadataRevision=metadataRevision+1 WHERE roomId=? AND metadataRevision=? RETURNING *`)
      .get(resourceId, modelName, id, revision) as RoomIndex | undefined;
  }
}

export class RoomStore {
  readonly db: Database.Database;
  readonly interactions: RoomInteractionStore;
  constructor(path: string, readonly info: RoomIndex, initial?: RoomState, policy: StageEvidencePolicy = "isolated") {
    this.db = new Database(path, { fileMustExist: !initial });
    this.interactions = new RoomInteractionStore(this.db, info.roomId);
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
        verifyRoomV2(this.db);
        verifyRoomV3(this.db);
        verifyRoomV4(this.db);
        verifyRoomV5(this.db);
        this.db.pragma("user_version = " + version);
      })();
    } catch (error) {
      this.db.close();
      if (error instanceof AppError) throw error;
      if (error instanceof SyntaxError || (error instanceof Database.SqliteError &&
          ["SQLITE_ERROR", "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(error.code))) throw damaged();
      throw error;
    }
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
    const rows = this.db.prepare(`SELECT data FROM group_turns t WHERE seq>? AND json_extract(data,'$.kind')='user'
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
    const rows = this.db.prepare("SELECT data FROM room_published_units WHERE turn_id=? AND revision=? ORDER BY ordinal")
      .all(turn.turnId, turn.revision) as Row[];
    return rows.map(row => JSON.parse(row.data));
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
    this.interactions.invalidate(turn, this.recent(turn.seq), now);
    this.db.prepare(`UPDATE room_stage_evidence_outbox SET status='cancelled',updated_at=?
      WHERE turn_id=? AND revision=?`).run(now, turn.turnId, turn.revision);
    this.clearEffects(turn);
    for (const table of ["room_published_units", "room_presentation_acks"])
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
    const state: RoomState = JSON.parse(row.data);
    if (!state || !Array.isArray(state.seats) || state.seats.some(s => !s || typeof s.roleId !== "string")
        || !Number.isInteger(state.version) || typeof state.ready !== "boolean") throw damaged();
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
  page(before = Number.MAX_SAFE_INTEGER, limit = 40) {
    const rows = this.db.prepare("SELECT seq,data FROM group_turns WHERE seq<? ORDER BY seq DESC LIMIT ?")
      .all(before, limit + 1) as Array<Row & {seq: number}>;
    const nextBefore = rows.length > limit ? rows[limit - 1]!.seq : null;
    return { nextBefore, turns: rows.slice(0, limit).reverse().map(parseTurn) };
  }
  recent(before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare(`SELECT data FROM group_turns
      WHERE seq<? AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      ORDER BY seq DESC LIMIT ?`).all(before, ROOM_INTERACTION_WINDOW) as Row[];
    return rows.reverse().map(parseTurn);
  }
  actorHistory(
    roleId: string,
    before: number,
    summarizedThrough = 0,
    minimumWitnessed = 12,
    requiredWitnesses?: readonly string[],
  ) {
    // 摘要需要完整的未总结区间。复核另取最近若干条亲历，离场期间的发言不占名额。
    const query = this.db.prepare(`SELECT data FROM group_turns WHERE seq>? AND seq<?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND EXISTS (SELECT 1 FROM json_each(data,'$.witnesses') WHERE value=?)
      ORDER BY seq DESC LIMIT ?`);
    const rows = query.all(summarizedThrough, before, roleId, -1) as Row[];
    if (rows.length < minimumWitnessed && summarizedThrough > 0)
      rows.push(...query.all(0, Math.min(before, summarizedThrough + 1), roleId, minimumWitnessed - rows.length) as Row[]);
    const turns = rows.reverse().map(parseTurn);
    // 摘要因成员重入场按见证范围不可见时，直接按当前全体见证人在存储层补读共同历史，防止私密对话在进入投影前挤掉早期共同记忆。
    const witnesses = requiredWitnesses?.length ? [...new Set(requiredWitnesses)] : [];
    if (witnesses.length > 0 && minimumWitnessed > 0) {
      const sharedExists = witnesses
        .map(() => "EXISTS (SELECT 1 FROM json_each(data,'$.witnesses') WHERE value=?)")
        .join(" AND ");
      const sharedRows = this.db.prepare(`SELECT data FROM group_turns WHERE seq<?
        AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
        AND ${sharedExists}
        ORDER BY seq DESC LIMIT ?`).all(before, ...witnesses, minimumWitnessed) as Row[];
      if (sharedRows.length > 0) {
        const bySeq = new Map<number, RoomTurn>();
        for (const turn of turns) bySeq.set(turn.seq, turn);
        for (const row of sharedRows) {
          const turn = parseTurn(row);
          if (!bySeq.has(turn.seq)) bySeq.set(turn.seq, turn);
        }
        return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      }
    }
    return turns;
  }
  find(turnId: string) {
    const row = this.db.prepare("SELECT data FROM group_turns WHERE turnId=?").get(turnId) as Row | undefined;
    return row && parseTurn(row);
  }
  latest(): RoomTurn | undefined {
    const row = this.db.prepare("SELECT data FROM group_turns ORDER BY seq DESC LIMIT 1").get() as Row | undefined;
    return row && parseTurn(row);
  }
  update(turn: RoomTurn) {
    this.db.prepare("UPDATE group_turns SET data=? WHERE turnId=?").run(JSON.stringify(turn), turn.turnId);
  }
  insert(turn: RoomTurn) {
    turn.seq = Number(this.db.prepare("INSERT INTO group_turns(turnId,data) VALUES(?, '')").run(turn.turnId).lastInsertRowid);
    this.update(turn);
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
          turn.witnesses.includes(roleId) ? turn : undefined };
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
