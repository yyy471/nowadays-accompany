import { sharedWith } from "../../domain/experience-visibility.js";
import type { MobileRoomScope, RoomTurn } from "../../domain/room-turn.js";

export function validMobileRoomScope(scope: MobileRoomScope) {
  return !!scope.hostId && !!scope.deviceId && !!scope.chatId && !!scope.roomId &&
    Number.isSafeInteger(scope.scopeVersion) && scope.scopeVersion > 0 &&
    Number.isSafeInteger(scope.fromSequence) && scope.fromSequence > 0 &&
    ["send", "continue", "nominate"].includes(scope.action);
}

export function sameMobileRoom(a: MobileRoomScope, b: MobileRoomScope): boolean {
  // 无关会话的增删也会改变整机版本。原发言按该群本身的授权编号和历史下界归属。
  return a.hostId === b.hostId && a.deviceId === b.deviceId && a.chatId === b.chatId &&
    a.roomId === b.roomId && a.fromSequence === b.fromSequence;
}

/** 只接收 RoomStore 的公开发言。玩家回看页带原稿，不能作为手机历史或模型上下文。 */
export function mobileRoomVisible(turn: RoomTurn, scope: MobileRoomScope, audience: readonly string[]): boolean {
  if (!validMobileRoomScope(scope) || !audience.length || !turn.turnId || !Array.isArray(turn.witnesses) ||
      turn.audienceSnapshot?.playerWitnessed === false || turn.channel !== "phone" || turn.deleted || turn.status !== "completed" ||
      typeof turn.content !== "string" || !turn.content.trim() ||
      !Number.isSafeInteger(turn.seq) || turn.seq < scope.fromSequence ||
      !Number.isSafeInteger(turn.revision) || turn.revision < 1) return false;
  if (turn.kind === "role") {
    if (!turn.speakerRoleId || !audience.includes(turn.speakerRoleId)) return false;
  } else if (turn.kind !== "user" || turn.speakerRoleId !== null) return false;
  if (turn.mobile !== undefined || turn.mobileWitnesses !== undefined) {
    if (!turn.mobile || !validMobileRoomScope(turn.mobile) || !sameMobileRoom(turn.mobile, scope) ||
        turn.witnesses.length || !Array.isArray(turn.mobileWitnesses) ||
        (turn.kind === "user" && turn.mobile.action !== "send")) return false;
    return sharedWith(turn.mobileWitnesses, audience);
  }
  return sharedWith(turn.witnesses, audience);
}
