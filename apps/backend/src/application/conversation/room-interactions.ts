import { questionParts } from "../../domain/room-exchange.js";
import { publishedForHistory } from "../../domain/room-observation.js";
import { roomOwnSpeech, type OpenInteraction, type RoomInteractionSignals } from "../../domain/room-interaction.js";
import type { RoomTurn } from "../../domain/room-turn.js";
import { playerAddress, playerSpeech } from "./room-address.js";

function requestKind(text: string): OpenInteraction["kind"] | undefined {
  if (/邀请|要不要(?:一起|来)|一起(?:去|来|走|吃|玩)|愿意(?:来|一起)|来不来/u.test(text)) return "invitation";
  if (/不同意|不赞成|不认同|有异议|反对|不这么看/u.test(text)) return "disagreement";
  if (/轮到你|交给你|你来(?:答|说|讲|接手|决定)|(?:请|麻烦|拜托)你(?:帮|接|来|拿|看|选|试|决定)|(?:先|接着|然后|再|最后|继续)(?:来)?(?:说|回答|作答|答|讲|发言)|请(?:回答|发言)/u.test(text)) return "handoff";
  if (/[?？]|(?:吗|呢|么)[。！!\s]*$|请问|想问/u.test(text)) return "question";
  return undefined;
}

/** 演员可以临场转向同伴。只从本人单一的直接问话或交接认定，多句话、转述和代演维持原安排。 */
export function directPeerRequest(turn: RoomTurn) {
  if (turn.kind !== "role" || turn.status !== "completed" || turn.deleted || (turn.addressedTo?.length ?? 0) > 1 ||
      turn.segments.some(s => s.otherSpeaker)) return;
  const speech = playerSpeech(roomOwnSpeech(turn)).trim();
  if (/[。!?;\n]\s*[^\s。!?;”」』"]/u.test(speech)) return;
  const kind = requestKind(speech);
  if (!kind || kind === "disagreement") return;
  const { called, silent } = playerAddress(speech, turn.before?.cast ?? []);
  if (called && !silent.size && called !== turn.speakerRoleId && turn.witnesses.includes(called)) return called;
}

export function roomInteractionSignals(turn: RoomTurn): RoomInteractionSignals {
  const parts: RoomInteractionSignals["parts"] = [];
  const requests: RoomInteractionSignals["requests"] = [];
  if (turn.kind === "narrator" || !publishedForHistory(turn)) return { requests, parts };
  const cast = turn.before?.cast ?? [];
  const speech = playerSpeech(turn.kind === "user" ? turn.content : roomOwnSpeech(turn));
  const declared = (turn.addressedTo ?? []).filter(id => turn.witnesses.includes(id) && id !== turn.speakerRoleId);
  let inherited: string[] = [], cursor = 0, priorQuestion = "";
  // playerSpeech 已去掉引文、动作和心声。将规范化后的子句映回原件 UTF-16 区间。
  const offsets: number[] = [];
  let normalized = "";
  for (const char of turn.content) {
    const value = char.normalize("NFKC").toLowerCase();
    for (let i = 0; i < value.length; i++) offsets.push(cursor);
    normalized += value;
    cursor += char.length;
  }
  offsets.push(cursor);
  cursor = 0;
  for (const [ordinal, raw] of speech.split(/(?<=[。!?;\n])|(?<=[吗呢么],)/u).entries()) {
    const sentence = raw.trim().replace(/,$/u, "");
    if (!sentence) continue;
    const from = normalized.indexOf(sentence, cursor);
    if (from < 0) continue;
    cursor = from + sentence.length;
    const kind = requestKind(sentence);
    const { targets, silent } = playerAddress(sentence, cast);
    // 连续呼语按各自对象拆分。面对全场的邀请不建立逐人催答。
    const listed = cast.filter(member => sentence.split(/[,、]/u).slice(0, -1)
      .some(n => n.trim() === member.name.normalize("NFKC").toLowerCase()));
    const group = listed.length > 1 && new Set(listed.map(m => m.name)).size === listed.length &&
      /你们|各自|分别|都|每人/u.test(sentence);
    if (group) inherited = listed.map(m => m.roleId);
    else if (targets.length) inherited = targets;
    else if (silent.size || /^(?:大家|各位|谁|你们|有人)/u.test(sentence) || listed.length || !kind) inherited = [];
    if (!kind || /转述|听说|据说|他说|她说|曾经问|如果|假如/u.test(sentence)) continue;
    const recipients = inherited.length ? inherited : turn.kind === "role" && declared.length === 1 &&
      !/大家|各位|你们|有人/u.test(sentence) ? declared : [];
    if (turn.status === "interrupted" && (kind !== "question" || !targets.length || !/[?？]$/u.test(sentence))) continue;
    const topic = /^(?:[^,]+,)?你呢[?？]$/u.test(sentence) && priorQuestion ? priorQuestion : sentence;
    if (kind === "question") priorQuestion = topic;
    for (const targetId of recipients) {
      if (!turn.witnesses.includes(targetId) || targetId === turn.speakerRoleId || silent.has(targetId)) continue;
      for (const part of questionParts(turn, topic, targetId, kind, ordinal, [offsets[from]!, offsets[cursor]!])) {
        requests.push({ kind, targetId });
        parts.push(part);
      }
    }
  }
  return { requests, parts };
}
