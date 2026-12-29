import { randomUUID } from "node:crypto";
import type { RoomTurn } from "../../domain/room-turn.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { observationHash } from "../../domain/room-observation.js";
import { ROOM_INTERACTION_WINDOW, type OpenInteraction } from "../../domain/room-interaction.js";
import { invalidateMobileRoom } from "../../storage/conversation/mobile-room-interactions.js";
import { mobileRoomVisible } from "./room-mobile-scope.js";
import { roomInteractionSignals } from "./room-interactions.js";

export function publishMobileTurn(room: RoomStore, turn: RoomTurn) {
  const scope = turn.mobile, witnesses = turn.mobileWitnesses;
  const db = room.db;
  invalidateMobileRoom(room, undefined, turn.turnId);
  if (!scope || !witnesses?.length || turn.witnesses.length || !mobileRoomVisible(turn, scope, witnesses)) return;
  db.prepare("INSERT INTO room_mobile_cognition VALUES(?,?,?,?,?,?,?,?,?)")
    .run(turn.turnId, turn.revision, room.info.createdAt, scope.chatId, scope.chatId,
      scope.audienceVersion ?? scope.chatId, turn.seq, JSON.stringify(witnesses), observationHash(turn));
  for (const id of witnesses) db.prepare("INSERT INTO room_mobile_witnesses VALUES(?,?)").run(turn.turnId, id);
  if (turn.speakerRoleId) db.prepare("INSERT INTO room_mobile_activity VALUES(?,?,?)")
    .run(turn.turnId,turn.speakerRoleId,turn.seq);
  // 仅在纯分类函数的副本上借用原始见证集合。
  const signals = roomInteractionSignals({ ...turn, witnesses });
  for (const part of signals.parts) {
    const { kind, targetId } = part;
    if (!witnesses.includes(targetId)) continue;
    const interaction: OpenInteraction = { interactionId: randomUUID(), roomId: scope.roomId,
      sourceTurnId: turn.turnId, sourceRevision: turn.revision, kind, initiatorId: turn.speakerRoleId ?? "player",
      targetIds: [targetId], witnessIds: witnesses, createdAtSequence: turn.seq,
      expiresAfterSequence: turn.seq + ROOM_INTERACTION_WINDOW, status: "open" };
    db.prepare("INSERT INTO room_mobile_interactions VALUES(?,?,?)")
      .run(turn.turnId, interaction.interactionId, JSON.stringify({ ...interaction, part }));
  }
}
