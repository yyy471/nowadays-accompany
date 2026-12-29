import Database from "better-sqlite3";
import type { RoomHistorySearch } from "../../domain/history-search.js";
import { AppError } from "../../domain/errors.js";
import { legacySpeakerCorrections } from "../../domain/message-segments.js";
import { ROOM_INTERACTION_WINDOW } from "../../domain/room-interaction.js";
import { MAX_SCENE_GOALS } from "../../domain/scene-ledger.js";
import { RoomInteractionStore } from "./room-interaction-store.js";
import type { RoomImageAnchor, RoomImageStatus, RoomIndex, RoomPresentationProgress, RoomPublishedSegment, RoomRecallSource, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { roomV3, roomV4, roomV5, roomV6, roomV7,
  verifyRoomV2, verifyRoomV3, verifyRoomV4, verifyRoomV5, verifyRoomV6, verifyRoomV7 } from "./room-schema.js";
import type { MainStageScope, RoomStageDelivery, RoomStagePolicyState, StageEvidencePolicy } from "../../domain/stage-evidence-scope.js";

const schema = `CREATE TABLE IF NOT EXISTS room_scheduler_state(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS group_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, turnId TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_scene_images(assetId TEXT PRIMARY KEY,turnId TEXT NOT NULL,revision INTEGER NOT NULL,layer TEXT NOT NULL,data BLOB NOT NULL,mediaType TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_receipts(key TEXT PRIMARY KEY, operation TEXT NOT NULL);`;

const version = 7;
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
        if (previous >= 6) verifyRoomV6(this.db);
        if (previous >= 7) verifyRoomV7(this.db);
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
        verifyRoomV2(this.db);
        verifyRoomV3(this.db);
        verifyRoomV4(this.db);
        verifyRoomV5(this.db);
        verifyRoomV6(this.db);
        verifyRoomV7(this.db);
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
      LEFT JOIN room_player_inputs ON turn_id=turnId WHERE seq<? ${where} ORDER BY seq DESC LIMIT ?`)
      .all(before, ...params, limit + 1) as Array<Row & {seq: number; turnId: string; original: string | null}>;
    const nextBefore = rows.length > limit ? rows[limit - 1]!.seq : null;
    const originals = new Map(rows.flatMap(row => row.original ? [[row.turnId, row.original] as const] : []));
    return { nextBefore, originals, turns: rows.slice(0, limit).reverse().map(parseTurn) };
  }
  recent(before = Number.MAX_SAFE_INTEGER, limit = ROOM_INTERACTION_WINDOW) {
    const rows = this.db.prepare(`SELECT data FROM group_turns
      WHERE seq<? AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
        AND json_extract(data,'$.content')<>''
      ORDER BY seq DESC LIMIT ?`).all(before, limit) as Row[];
    return rows.reverse().map(parseTurn);
  }
  /** 插入多次预点名后，先前的单人指名可能已在接话窗口以外。只承认正式答复了这一版的当前发言。 */
  answeredCall(player: RoomTurn, roleId: string) {
    return !!this.db.prepare(`SELECT 1 FROM group_turns WHERE seq>?
      AND json_extract(data,'$.speakerRoleId')=? AND json_extract(data,'$.replyToTurnId')=?
      AND coalesce(json_extract(data,'$.replyToRevision'),1)=?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      LIMIT 1`).get(player.seq, roleId, player.turnId, player.revision);
  }
  // 发言和阶段复核只看最近的共同见证。即使摘要连续失败，也不会把全部旧记录加载到内存。
  actorHistory(roleId: string, before: number, limit = 12, audience: readonly string[] = []) {
    return this.witnessedTurns(roleId, audience, 0, before, limit, "DESC").reverse();
  }
  // 摘要从旧游标向后赶进度，不能跳过长期旁听或摘要失败时积压的共同经历。
  summaryBatch(roleId: string, audience: readonly string[], after: number, before: number, limit: number) {
    return this.witnessedTurns(roleId, audience, after, before, limit, "ASC");
  }
  private witnessedTurns(roleId: string, audience: readonly string[], after: number, before: number,
      limit: number, direction: "ASC" | "DESC") {
    const ids = [...new Set([roleId, ...audience])];
    const rows = this.db.prepare(`SELECT data FROM group_turns WHERE seq>? AND seq<?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND ${witnessedByAll(ids)} ORDER BY seq ${direction} LIMIT ?`).all(after, before, ...ids, Math.max(0, limit)) as Row[];
    return rows.map(parseTurn);
  }
  hasEarlierSpeech(roleId: string, audience: readonly string[], before: number) {
    const ids = [...new Set([roleId, ...audience])];
    return !!this.db.prepare(`SELECT 1 FROM group_turns WHERE seq<? AND json_extract(data,'$.speakerRoleId')=?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND ${witnessedByAll(ids)} ORDER BY seq DESC LIMIT 1`).get(before, roleId, ...ids);
  }
  /** 角色只能直接接续最近八条有效原件。按提议的序号一次取回本人原件及这个窗口内同版、共同见证的直接答复。 */
  proposalTurns(roleId: string, before: number, audience: readonly string[], sequences: readonly number[]): RoomTurn[] {
    const ids = [...new Set(audience)];
    const wanted = [...new Set(sequences.filter(seq => Number.isSafeInteger(seq) && seq > 0 && seq < before))]
      .slice(0, MAX_SCENE_GOALS);
    if (!ids.includes(roleId) || !wanted.length) return [];
    // 和 recent 一样先数有效棒次，再核对见证。删除或中断不占名额，未共同见证的中间棒不延长接续期限。
    const valid = `json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND json_extract(data,'$.content')<>''`;
    // CROSS JOIN 固定从少量提议按主键寻找后继，避免 SQLite 反向扫描整间房的答复。
    const rows = this.db.prepare(`WITH proposals AS MATERIALIZED (
      SELECT seq,turnId,json_extract(data,'$.revision') AS revision FROM group_turns
      WHERE seq IN (SELECT value FROM json_each(?)) AND ${valid} AND ${witnessedByAll(ids)}
        AND json_extract(data,'$.kind')='role' AND json_extract(data,'$.speakerRoleId')=?
    )
    SELECT json_remove(data,'$.preSeat','$.seatSnapshot','$.previousScene','$.before.ledger','$.afterLedger','$.beatIntent') AS data
    FROM group_turns WHERE seq IN (
      SELECT seq FROM proposals UNION ALL
      SELECT r.seq FROM proposals p CROSS JOIN group_turns r WHERE r.seq IN (
        SELECT seq FROM group_turns WHERE seq>p.seq AND seq<? AND ${valid} ORDER BY seq LIMIT ?
      ) AND json_extract(r.data,'$.replyToTurnId')=p.turnId
        AND coalesce(json_extract(r.data,'$.replyToRevision'),1)=p.revision
    ) AND json_extract(data,'$.kind')='role' AND ${witnessedByAll(ids)} ORDER BY seq`)
      .all(JSON.stringify(wanted), ...ids, roleId, before, ROOM_INTERACTION_WINDOW, ...ids) as Row[];
    return rows.map(parseTurn);
  }
  /** 先按本次听众过滤再计条数，离席期间的谈话不挤占回看窗口。只读现行版本，不建立第二份记忆。 */
  earlierSharedLines(before: number, audience: readonly string[], distantTerms?: readonly string[]): RoomRecallSource[] {
    const ids = [...new Set(audience)];
    if (!ids.length || before <= 1) return [];
    const visible = `json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND json_extract(data,'$.content')<>'' AND ${witnessedByAll(ids)}`;
    const select = `SELECT seq,turnId,
      json_extract(data,'$.revision') AS revision, coalesce(json_extract(data,'$.channel'),'scene') AS channel,
      json_extract(data,'$.kind') AS kind, json_extract(data,'$.name') AS name, json_extract(data,'$.content') AS content,
      (json_extract(data,'$.boundary.sourceTurnId') IS turnId AND
       json_extract(data,'$.boundary.sourceRevision') IS json_extract(data,'$.revision')) AS startsScene,
      EXISTS (SELECT 1 FROM json_each(data,'$.segments') WHERE json_extract(value,'$.otherSpeaker') IS NOT NULL) AS includesOtherSpeaker,
      json_extract(data,'$.replyToTurnId') AS replyToTurnId, coalesce(json_extract(data,'$.replyToRevision'),1) AS replyToRevision
      FROM group_turns WHERE seq<? AND ${visible}`;
    const rows = this.db.prepare(select + " ORDER BY seq DESC LIMIT 512").all(before, ...ids) as RoomRecallSource[];
    const first = rows.at(-1)?.seq;
    // 明确追问旧事才向更早的记录定位。三人依次接话后玩家才可能交接物件，相邻原件逐条核验可见性。
    if (distantTerms?.length && rows.length === 512 && first && first > 1) {
      const olderLines = this.db.prepare(`SELECT seq, json_extract(data,'$.content') AS content
        FROM group_turns WHERE seq<? AND ${visible} ORDER BY seq`).iterate(first, ...ids);
      const hits = distantAnchors(olderLines as Iterable<{ seq: number; content: string }>, distantTerms);
      if (hits.length) {
        const near = hits.flatMap(seq => Array.from({ length: ROOM_INTERACTION_WINDOW + 1 }, (_, i) => seq + i));
        const older = this.db.prepare(select + " AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq DESC")
          .all(first, ...ids, JSON.stringify(near)) as RoomRecallSource[];
        rows.push(...older);
      }
    }
    return rows.reverse();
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
