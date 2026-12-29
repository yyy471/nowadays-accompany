import { roomOwnSpeech } from "./room-interaction.js";
import { observationHash } from "./room-observation.js";
import type { FactSource, RelationPulse, RoomTurn } from "./room-turn.js";

export interface UtteranceAct {
  function: "安慰" | "建议" | "附和" | "追问" | "质疑" | "反驳" | "澄清" | "行动" | "转交" | "拒绝";
  topicKey: string;
  targetIds: string[];
  stance: "赞成" | "保留" | "反对" | "未表态";
  contribution: "行动" | "依据" | "未见新增";
  confidence: "explicit" | "weak";
  sourceRef: FactSource;
}

const patterns: Array<[UtteranceAct["function"], RegExp]> = [
  ["拒绝", /拒绝|不愿意|不想(?:说|答|去)|不回答|别再问|不参加|恕不/],
  ["反驳", /不同意|不赞成|不认同|反对|说错了|不对[。，！]|并不是/],
  ["澄清", /更正|澄清|我指的是|我的意思是|准确地说|应该是/],
  ["质疑", /凭什么|怎么可能|确定吗|真的[吗？]|有什么依据|为什么|质疑/],
  ["转交", /你来(?:答|说|决定)|交给你|轮到你|你接着/],
  ["安慰", /别(?:再)?(?:怪自己|自责|苛责|内疚|怕|急|慌|难过|担心|紧张|着急)|不用(?:这么|太)?(?:自责|苛责|怪自己|怕|担心|着急)|不是你的错|已经很努力|已经尽力|做得已经够好|没事的|没关系|有我在|陪着你|放心吧|会好起来/],
  ["建议", /不如|要不|建议|可以先|试试|最好|不妨/],
  ["追问", /[?？]|[吗呢]。?$/],
  ["附和", /同意|赞成|支持|说得对|我也|没错|确实|好[的啊]|没问题/],
];

export function sourceOf(t: RoomTurn, ordinal = 0): FactSource {
  return { turnId: t.turnId, revision: t.revision, sourceHash: observationHash(t), ordinal };
}

export function utteranceAct(t: RoomTurn, target?: RoomTurn): UtteranceAct | undefined {
  if (t.kind !== "role" || t.status !== "completed" || t.deleted || t.mobile || !t.speakerRoleId) return;
  const text = roomOwnSpeech(t);
  const action = t.channel !== "phone" && t.segments.some(s => s.kind === "narration" && !s.otherSpeaker &&
    /拿|放|递|扶|打开|走|跑|拉|取|推|倒|交/.test(s.text));
  const hit = patterns.find(([,re]) => re.test(text));
  if (!hit && !action) return;
  const fn = hit?.[0] ?? "行动";
  const detail = /因为|根据|刚查|我负责|具体|例如|[0-9]|[一二三四五六七八九十]+点/.test(text);
  const topic = /车票|雨伞|咖啡|门票|集合|车站|出发|行李|考试|比赛|安全|迟到|钥匙|路线|作业/.exec(text)?.[0];
  const reply = target && t.replyToTurnId === target.turnId && (t.replyToRevision ?? 1) === target.revision ? target : undefined;
  return { function: fn, targetIds: [...new Set(t.addressedTo)].sort(),
    topicKey: topic ?? (reply ? reply.turnId + "/" + reply.revision : "unknown"),
    stance: fn === "附和" ? "赞成" : fn === "质疑" ? "保留" : ["拒绝","反驳"].includes(fn) ? "反对" : "未表态",
    contribution: action ? "行动" : detail ? "依据" : "未见新增",
    confidence: text.length < 5 && !action ? "weak" : "explicit", sourceRef: sourceOf(t) };
}

/** 只在同一轮的连续两次明确行为上提示。没有依据时不猜下一席的立场。 */
export function repeatedBehavior(history: readonly RoomTurn[]) {
  const [a,b] = history.slice(-2);
  if (!a || !b || a.kind !== "role" || b.kind !== "role" || a.channel !== b.channel ||
      a.before?.boundary?.generation !== b.before?.boundary?.generation || a.speakerRoleId === b.speakerRoleId ||
      a.advance?.afterSequence !== b.advance?.afterSequence) return;
  const player = history.slice().reverse().find(t => t.kind === "user");
  if (/逐个|依次|每人|各自|分别|投票|表态|确认|核对|安全|几点|时间|都说|都答|是否同意/.test(player?.content ?? "")) return;
  const act = (t: RoomTurn) => utteranceAct(t, history.find(h => h.turnId === t.replyToTurnId));
  const left = act(a), right = act(b);
  if (!left || !right || left.confidence !== "explicit" || right.confidence !== "explicit") return;
  // 同一玩家发言后连续两棒接力（即便第二棒顺着前一位同伴接话或未显式标 replyToTurnId）属于同一交流轮。
  const samePlayerExchange = !!player && a.seq > player.seq && b.seq > a.seq &&
    (!b.replyToTurnId || b.replyToTurnId === player.turnId || b.replyToTurnId === a.turnId) &&
    (!a.replyToTurnId || a.replyToTurnId === player.turnId);
  const leftTopic = left.topicKey !== "unknown" ? left.topicKey : (samePlayerExchange ? player.turnId + "/" + player.revision : "unknown");
  const rightTopic = right.topicKey !== "unknown" && (!samePlayerExchange || right.topicKey !== a.turnId + "/" + a.revision)
    ? right.topicKey : (samePlayerExchange ? player.turnId + "/" + player.revision : "unknown");
  // 导演省略对象时，接话来源不等于安抚对象。旧棒缺少标记时仅在没有明示称呼时推断。
  if (samePlayerExchange && left.function === "安慰" && right.function === "安慰" &&
      b.inferredAudience !== false && b.replyToTurnId === a.turnId && (b.replyToRevision ?? 1) === a.revision &&
      right.targetIds.length === 1 && right.targetIds[0] === a.speakerRoleId &&
      !roomOwnSpeech(b).includes(a.name) && !b.explicitHandoff &&
      (!left.targetIds.length || left.targetIds.join() === "player")) right.targetIds = ["player"];
  const sameTarget = left.targetIds.join() === right.targetIds.join() ||
    (samePlayerExchange && [left.targetIds, right.targetIds].every(ids => ids.length === 0 || (ids.length === 1 && ids[0] === "player")));
  if (rightTopic === "unknown" || leftTopic !== rightTopic || left.function !== right.function ||
      !sameTarget || right.contribution !== "未见新增" ||
      !["安慰","建议","追问","附和"].includes(right.function) || /安全|时间|几点|确认|投票/.test(roomOwnSpeech(b))) return;
  return { function: right.function, count: 2, targetIds: right.targetIds.length ? right.targetIds : (samePlayerExchange ? ["player"] : []) };
}

const reactions: Array<[RelationPulse["kind"], RegExp]> = [
  ["道歉", /对不起|抱歉|我道歉|是我错了/], ["拒绝", /拒绝|我不愿|不参加|别再问|不想答|不答应/],
  ["维护", /别怪|不要怪|别为难|不许欺负|替你说句|我来替你/], ["缓和", /都冷静|先别吵|别争了|缓一缓|各退一步/],
  ["反驳", /不同意|不赞成|不认同|反对|你错了|说错了|不对[。，！]/],
  ["质疑", /凭什么|你确定|有什么依据|你为什么|怎么可能|我质疑/],
  ["支持", /我支持|我同意|我赞成|我站你这边|你说得对|我认同/],
];

export function relationPulse(t: RoomTurn, target: RoomTurn | undefined, interaction: number): RelationPulse | undefined {
  if (!t.speakerRoleId || !t.witnesses.includes(t.speakerRoleId) || t.addressedTo?.length !== 1) return;
  const to = t.addressedTo[0]!;
  const act = utteranceAct(t, target);
  if (t.deleted || t.mobile || t.kind !== "role" || t.status !== "completed" || to === t.speakerRoleId ||
      !t.witnesses.includes(to) || t.audienceSnapshot?.playerWitnessed === false) return;
  const text = roomOwnSpeech(t);
  if (/听说|据说|转述|如果|假如|别人说|他说|她说|引用/.test(text)) return;
  const kind = reactions.find(([, re]) => re.test(text))?.[0];
  if (!kind) return;
  const refs = [sourceOf(t)];
  if (t.replyToTurnId) {
    if (!target || target.turnId !== t.replyToTurnId || target.revision !== (t.replyToRevision ?? 1) ||
        target.deleted || target.status !== "completed" || target.mobile || !target.witnesses.includes(to) ||
        !target.witnesses.includes(t.speakerRoleId) || target.audienceSnapshot?.playerWitnessed === false) return;
    refs.push(sourceOf(target));
  }
  return { fromRoleId: t.speakerRoleId, toRoleId: to, kind, topicKey: act?.topicKey ?? t.replyToTurnId ?? t.turnId,
    sourceRefs: refs, witnessIds: t.witnesses.filter(id => !target || target.witnesses.includes(id)),
    createdSequence: t.seq, expiresAtInteraction: interaction + 6, visibility: "witnesses" };
}
