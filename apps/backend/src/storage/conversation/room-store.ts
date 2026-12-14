import Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { legacySpeakerCorrections } from "../../domain/message-segments.js";
import type { RoomIndex, RoomState, RoomTurn } from "../../domain/room-turn.js";

const schema = `CREATE TABLE IF NOT EXISTS room_scheduler_state(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS group_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, turnId TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_scene_images(assetId TEXT PRIMARY KEY,turnId TEXT NOT NULL,revision INTEGER NOT NULL,layer TEXT NOT NULL,data BLOB NOT NULL,mediaType TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS room_receipts(key TEXT PRIMARY KEY, operation TEXT NOT NULL);`;

const version = 2;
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
  constructor(path: string, readonly info: RoomIndex, initial?: RoomState) {
    this.db = new Database(path, { fileMustExist: !initial });
    try {
      const previous = this.db.pragma("user_version", { simple: true }) as number;
      if (previous < 0 || previous > version)
        throw new AppError(503, "ROOM_VERSION_UNSUPPORTED", "当前应用不支持此房间的数据版本");
      if (initial) {
        this.db.pragma("journal_mode=WAL");
      } else {
        // 先确认基础结构、调度行和末棒可读。既有空库不得套用建库流程。
        this.read();
        this.latest();
        this.db.prepare("SELECT operation FROM room_receipts WHERE key=?");
        if (previous >= 1) this.db.prepare("SELECT assetId FROM room_scene_images");
        if (previous === version) this.db.prepare("SELECT roleId,seq,revision FROM room_deliveries");
      }
      if (previous < version) this.db.transaction(() => {
        this.db.exec(schema);
        if (initial) this.save(initial);
        if (previous === 0) this.correctSpeakers();
        this.db.exec(`CREATE TABLE IF NOT EXISTS room_deliveries(
          roleId TEXT NOT NULL, seq INTEGER NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(roleId,seq)) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS room_delivery_turn ON room_deliveries(seq, revision);
          INSERT OR IGNORE INTO room_deliveries(roleId,seq,revision)
            SELECT w.value,t.seq,json_extract(t.data,'$.revision') FROM group_turns t,
              json_each(t.data,'$.witnesses') w WHERE json_extract(t.data,'$.deliveryPending')=1;`);
        this.db.pragma("user_version = " + version);
      })();
    } catch (error) {
      this.db.close();
      throw error;
    }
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
    this.db.prepare("INSERT OR REPLACE INTO room_scheduler_state VALUES(1,?)").run(JSON.stringify(state));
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
  recent() {
    const rows = this.db.prepare(`SELECT data FROM group_turns
      WHERE json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      ORDER BY seq DESC LIMIT 8`).all() as Row[];
    return rows.reverse().map(parseTurn);
  }
  actorHistory(roleId: string, before: number, summarizedThrough = 0, minimumWitnessed = 12) {
    // 摘要需要完整的未总结区间。复核另取最近若干条亲历，离场期间的发言不占名额。
    const query = this.db.prepare(`SELECT data FROM group_turns WHERE seq>? AND seq<?
      AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
      AND EXISTS (SELECT 1 FROM json_each(data,'$.witnesses') WHERE value=?)
      ORDER BY seq DESC LIMIT ?`);
    const rows = query.all(summarizedThrough, before, roleId, -1) as Row[];
    if (rows.length < minimumWitnessed && summarizedThrough > 0)
      rows.push(...query.all(0, Math.min(before, summarizedThrough + 1), roleId, minimumWitnessed - rows.length) as Row[]);
    return rows.reverse().map(parseTurn);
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
    const insert = this.db.prepare("INSERT OR IGNORE INTO room_deliveries VALUES(?,?,?)");
    for (const roleId of turn.witnesses) insert.run(roleId, turn.seq, turn.revision);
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
          !turn.deleted && turn.status === "completed" && turn.witnesses.includes(roleId) ? turn : undefined };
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
