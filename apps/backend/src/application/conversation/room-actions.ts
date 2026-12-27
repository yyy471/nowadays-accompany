import type { RoomTurn } from "../../domain/room-turn.js";

/** 只识别玩家亲自向全场发出的明确邀请。没点名也可有人婉拒，意愿仍由本人决定。 */
export function invitesAnyone(line: string) {
  if (/(?:不用|别|不要|无需|不许)(?:再|急着)?(?:回|答|理|接|说|开口|出声)|不必|先别|安静|保持沉默|随口|反问|自言自语|以前|记得|上次|当时|转述|假如|要不是|没人|他问|她问/u.test(line))
    return false;
  return line.split(/[。!;?\n]/u).some(part => {
    const offer = /^\s*(?:你们|大家|还有)?(?:有谁|谁|有没有人)(?:还|也|要是)?(?:想|愿意|要|来|有空)([^,]{0,28})(.*)$/u.exec(part);
    if (!offer || /^(?:不|是|说|知道|听说)/u.test(offer[1]!)) return false;
    return /(?:一起|一块儿?|跟我|和我|陪我|来一)/u.test(offer[1]!) ||
      /^,\s*我(?:可以|能|来|陪|请|带|等|给|有|负责)/u.test(offer[2]!);
  });
}

// 本轮确实有同伴在接对方的话，不能拿另一人的“好”、撤回前的问句或场外转述凑成一对。
function pair(a: RoomTurn, b: RoomTurn) {
  return a.kind === "role" && b.kind === "role" && a.speakerRoleId && b.speakerRoleId &&
    a.speakerRoleId !== b.speakerRoleId && b.seq === a.seq + 1 && !a.deleted && !b.deleted &&
    a.status === "completed" && b.status === "completed" && a.channel !== "phone" && b.channel !== "phone" &&
    a.addressedTo?.includes(b.speakerRoleId) && b.addressedTo?.includes(a.speakerRoleId) &&
    b.replyToTurnId === a.turnId && (b.replyToRevision ?? 1) === a.revision;
}

/** 只看玩家刚开口前的同场搭档。是否仍在做那件事、能否听清另一边，由导演按正文判断。 */
export function recentPartners(history: readonly RoomTurn[]) {
  const at = history.length - (history.at(-1)?.kind === "user" ? 1 : 2);
  if (at < 2) return false;
  const user = history[at]!;
  if (user.kind !== "user" || user.deleted || user.status !== "completed" || user.boundary ||
      user.channel === "phone" || history[at - 1]!.seq + 1 !== user.seq) return false;
  const next = history[at + 1];
  if (next && (next.kind !== "role" || next.seq !== user.seq + 1 || next.status !== "completed" ||
      next.deleted || next.channel === "phone")) return false;
  const a = history[at - 2]!, b = history[at - 1]!;
  return !!pair(a, b) && [a, b].some(t => t.segments.some(s => s.kind === "narration" && !s.otherSpeaker));
}
