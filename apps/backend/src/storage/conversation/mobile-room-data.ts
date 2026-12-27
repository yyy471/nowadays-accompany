import type { RoomTurn, MobileRoomScope } from "../../domain/room-turn.js";
import type { RoomStore } from "./room-store.js";

export interface RoomRequestRecord {
  operation: MobileRoomScope["action"];
  requestHash: string;
  turnId: string | null;
}

export function roomRequest(room: RoomStore, scope: MobileRoomScope, submissionId: string) {
  return room.db.prepare(`SELECT operation,request_hash AS requestHash,turn_id AS turnId
    FROM room_mobile_requests WHERE host_id=? AND device_id=? AND chat_id=? AND submission_id=?`)
    .get(scope.hostId, scope.deviceId, scope.chatId, submissionId) as RoomRequestRecord | undefined;
}

export function recordRoomRequest(room: RoomStore, scope: MobileRoomScope, submissionId: string, digest: string, turnId?: string) {
  room.db.prepare(`INSERT INTO room_mobile_requests(host_id,device_id,chat_id,submission_id,operation,request_hash,turn_id)
    VALUES(?,?,?,?,?,?,?)`).run(scope.hostId, scope.deviceId, scope.chatId, submissionId, scope.action, digest, turnId ?? null);
}

export interface RoomPublicRow {
  turn: RoomTurn;
  read: boolean;
  submission?: string;
}

// 不使用房间玩家视图。数据库中的底稿、现场、后台任务、导演和私人席位快照均不投影给手机。
export function roomPhoneRows(room: RoomStore, scope: MobileRoomScope,
  options: { limit?: number; turnId?: string } = {}): RoomPublicRow[] {
  const rows = room.db.prepare(`SELECT t.turnId,t.seq,t.data,r.revision,q.submission_id
    FROM group_turns t LEFT JOIN room_mobile_reads r ON r.turn_id=t.turnId
    LEFT JOIN room_mobile_requests q ON q.turn_id=t.turnId AND q.host_id=? AND q.device_id=? AND q.chat_id=?
    WHERE t.seq>=? AND json_extract(t.data,'$.channel')='phone'
      AND json_extract(t.data,'$.status')='completed' AND COALESCE(json_extract(t.data,'$.deleted'),0)=0
      AND NOT EXISTS(SELECT 1 FROM room_player_inputs p WHERE p.turn_id=t.turnId)
      AND (? IS NULL OR t.turnId=?)
    ORDER BY t.seq DESC LIMIT ?`).iterate(scope.hostId, scope.deviceId, scope.chatId, scope.fromSequence,
      options.turnId ?? null, options.turnId ?? null, options.limit ?? -1) as Iterable<{
      turnId: string; seq: number; data: string; revision: number | null; submission_id: string | null;
    }>;
  const result: RoomPublicRow[] = [];
  for (const row of rows) {
    const turn: RoomTurn = JSON.parse(row.data);
    if (turn.turnId !== row.turnId || turn.seq !== row.seq) continue;
    // 同设备的手机用户行必须同时具备来源标记和在原写入事务内生成的回执。
    if (turn.kind === "user" && Boolean(turn.mobile) !== Boolean(row.submission_id)) continue;
    result.push({ turn, read: turn.revision === row.revision, ...(row.submission_id && { submission: row.submission_id }) });
  }
  return result.reverse();
}

export function roomMessageRead(room: RoomStore, turn: Pick<RoomTurn, "turnId" | "revision">) {
  return !!room.db.prepare("SELECT 1 FROM room_mobile_reads WHERE turn_id=? AND revision=?").get(turn.turnId, turn.revision);
}

export function markRoomMessages(room: RoomStore, entries: readonly { messageId: string; revision: number; sender: string }[]) {
  const insert = room.db.prepare(`INSERT INTO room_mobile_reads(turn_id,revision) VALUES (?,?)
    ON CONFLICT(turn_id) DO UPDATE SET revision=excluded.revision WHERE revision<excluded.revision`);
  for (const item of entries) if (item.sender === "role") insert.run(item.messageId, item.revision);
}
