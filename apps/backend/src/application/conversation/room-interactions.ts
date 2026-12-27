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
  const requests: RoomInteractionSignals["requests"] = [];
  if (turn.kind === "narrator" || turn.status !== "completed" || turn.deleted) return { requests, declined: false };
  const cast = turn.before?.cast ?? [];
  const speech = turn.kind === "user" ? playerSpeech(turn.content) : roomOwnSpeech(turn);
  const declared = (turn.addressedTo ?? []).filter(id => turn.witnesses.includes(id) && id !== turn.speakerRoleId);
  for (const sentence of speech.split(/(?<=[。!?！？;；\n])/u)) {
    const kind = requestKind(sentence);
    if (!kind) continue;
    const { targets, silent } = playerAddress(sentence, cast);
    const recipients = targets.length ? targets : turn.kind === "role" && declared.length === 1 ? declared : [];
    for (const targetId of recipients) {
      if (turn.witnesses.includes(targetId) && targetId !== turn.speakerRoleId && !silent.has(targetId))
        requests.push({ kind, targetId });
    }
  }
  // “说给某人听”和“等某人应答”分开，不把导演指定的受话人当成又一次交办。
  const declined = /(?:^|[“「『，,。！!\s])(?:我|这次我)?(?:还是|先|暂时)?(?:拒绝|不(?:想|愿|方便)(?:说|答|回答|回应|去|参加)|不回答|不去了|不参加|算了吧|不了[。！!，,\s]|请跳过我)/u.test(speech);
  return { requests, declined };
}
