import { resolveInteractionParts, type InteractionPart } from "../../domain/room-exchange.js";
import type { RoomStore } from "./room-store.js";
import { speakerActivity, type OpenInteraction } from "../../domain/room-interaction.js";
import type { MobileRoomScope, RoomTurn } from "../../domain/room-turn.js";
import { observationHash } from "../../domain/room-observation.js";
import type { MobileMessage } from "../../domain/mobile.js";

// 只解释当前公开棒的结构化信号。正文里的「@我」、推断的受话人和席位私有记录均不算提及。
export function phoneInteraction(turn: RoomTurn, audience: readonly string[]) {
  const targets = Array.isArray(turn.addressedTo) && !turn.inferredAudience ? turn.addressedTo : [];
  const mentionedMe = turn.kind === "role" && targets.includes("player");
  const handoff = turn.explicitHandoff && targets.some(id => id === "player" || audience.includes(id));
  const replyKind: NonNullable<MobileMessage["replyKind"]> =
    handoff || turn.beatFunction === "yield" ? "handoff" :
    turn.beatFunction === "support" ? "agree" :
    turn.beatFunction === "counter" || turn.beatFunction === "challenge" ? "disagree" :
    turn.kind === "user" && targets.some(id => audience.includes(id)) ? "invite" : "answer";
  return { mentionedMe, replyKind };
}

export function invalidateMobileRoom(room: RoomStore, chatId?: string, turnId?: string) {
  room.db.prepare(`DELETE FROM room_mobile_cognition WHERE (? IS NULL OR chat_id=?) AND (? IS NULL OR turn_id=?)`)
    .run(chatId ?? null, chatId ?? null, turnId ?? null, turnId ?? null);
}

export function mobileInteractionState(room: RoomStore, scope: MobileRoomScope, recent: RoomTurn[], audience: string[]) {
  const db = room.db;
  const eligible = recent.filter(t => t.mobile && t.mobile.chatId === scope.chatId &&
    t.mobile.audienceVersion === scope.audienceVersion && t.status === "completed" && !t.deleted &&
    !t.witnesses.length && audience.every(id => t.mobileWitnesses?.includes(id)));
  const ids = JSON.stringify(eligible.map(t => t.turnId));
  const parameters = [room.info.createdAt, scope.chatId, scope.chatId, scope.audienceVersion ?? scope.chatId, ids];
  const where = `c.room_generation=? AND c.chat_id=? AND c.grant_id=? AND c.audience_version=?
    AND c.turn_id IN (SELECT value FROM json_each(?))`;
  const valid = (id: string, hash: string) => eligible.some(t => t.turnId === id && observationHash(t) === hash);
  const rows = db.prepare(`SELECT c.turn_id,c.source_hash,i.data_json FROM room_mobile_cognition c
    JOIN room_mobile_interactions i USING(turn_id) WHERE ${where} ORDER BY c.seq DESC`).all(...parameters) as
    { turn_id: string; source_hash: string; data_json: string }[];
  const open = rows.flatMap(r => {
    if (!valid(r.turn_id, r.source_hash)) return [];
    const { part, ...item } = JSON.parse(r.data_json) as OpenInteraction & { part?: InteractionPart };
    if (item.sourceTurnId !== r.turn_id || !item.targetIds.every(id => audience.includes(id)) ||
        !audience.every(id => item.witnessIds.includes(id)) || item.expiresAfterSequence < (recent.at(-1)?.seq ?? 0)) return [];
    return [{ item, part }];
  });
  // 只认已公开、仍有原件证明的回答。一次核对同一来源下的全部子问，避免短答同时销掉多项。
  const remaining = new Set(open.flatMap(({ part }) => part ? [part] : []));
  const published = new Set((db.prepare(`SELECT c.turn_id,c.source_hash FROM room_mobile_cognition c
    WHERE ${where}`).all(...parameters) as { turn_id: string; source_hash: string }[])
    .filter(row => valid(row.turn_id, row.source_hash)).map(row => row.turn_id));
  for (const turn of eligible) {
    if (!turn.replyToTurnId || !published.has(turn.turnId)) continue;
    const candidates = open.flatMap(({ item, part }) =>
      part && remaining.has(part) && item.createdAtSequence < turn.seq ? [part] : []);
    const source = eligible.find(t => t.turnId === turn.replyToTurnId);
    for (const resolution of resolveInteractionParts(candidates, { ...turn, witnesses: turn.mobileWitnesses! }, source))
      remaining.delete(resolution.part);
  }
  const interactions = open.flatMap(({ item, part }) => {
    // 旧记录没有可核对的分句时，保留到原本的过期窗口。
    return !part || remaining.has(part) ? [item] : [];
  });
  const activity = db.prepare(`SELECT c.turn_id,c.source_hash,a.role_id AS speakerRoleId,a.seq
    FROM room_mobile_cognition c JOIN room_mobile_activity a USING(turn_id) WHERE ${where} ORDER BY a.seq`)
    .all(...parameters) as { turn_id: string; source_hash: string; speakerRoleId: string; seq: number }[];
  const spoken = activity.filter(r => valid(r.turn_id, r.source_hash));
  return { interactions, activity: new Map(audience.map(id => [id, speakerActivity(id, spoken)])) };
}
