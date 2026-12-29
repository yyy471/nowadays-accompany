import { sharedWith } from "./experience-visibility.js";
import { observationHash } from "./room-observation.js";
import type { RoomTurn } from "./room-turn.js";

export type InteractionKind = "question" | "invitation" | "disagreement" | "handoff";
export interface InteractionPart {
  sourceTurnId: string;
  sourceRevision: number;
  clauseOrdinal: number;
  sourceSpan: [number, number];
  initiatorId: string;
  targetId: string;
  witnessIds: readonly string[];
  kind: InteractionKind;
  topicKey: string;
  expectedAnswerType: "time" | "place" | "boolean" | "choice" | "open";
  sourceHash: string;
}

export interface InteractionResolution {
  part: InteractionPart;
  ordinal: number;
  span: [number, number];
  resolution: "answered" | "declined";
  confidence: "topic" | "unique";
}

const topics: [string, RegExp][] = [
  ["umbrella", /伞/u], ["ticket", /票/u], ["tea", /茶/u], ["departure", /出发|动身|启程/u],
  ["arrival", /抵达|到达|到站|到家|到场/u], ["seat", /座|位子/u], ["coffee", /咖啡/u],
];
const topicOf = (text: string) => topics.find(([, re]) => re.test(text))?.[0] ?? "other";
const timeQuestion = /几点|什么时候|何时|多久|哪天|几号|多长时间/u;
const placeQuestion = /在哪|哪里|哪儿|哪[家个一]?(?:站|门|店|地方)|何处|去哪|什么地方/u;

export function questionParts(turn: RoomTurn, text: string, targetId: string, kind: InteractionPart["kind"],
    clauseOrdinal: number, sourceSpan: [number, number]): InteractionPart[] {
  const types: InteractionPart["expectedAnswerType"][] = [];
  if (timeQuestion.test(text)) types.push("time");
  if (placeQuestion.test(text)) types.push("place");
  if (!types.length) types.push(kind === "invitation" || /吗|是否|有没有|没[?？]|能不能|愿不愿/u.test(text) ? "boolean" :
    /还是|哪个|选哪/u.test(text) ? "choice" : "open");
  return types.map(expectedAnswerType => ({
    sourceTurnId: turn.turnId, sourceRevision: turn.revision, clauseOrdinal, sourceSpan,
    initiatorId: turn.speakerRoleId ?? "player", targetId, witnessIds: turn.witnesses, kind,
    topicKey: topicOf(text), expectedAnswerType, sourceHash: observationHash(turn),
  }));
}

const refusal = /拒绝|不(?:想|愿|方便)(?:说|答|回答|回应|去|参加)|不回答|不去了|不参加|算了吧|不了[。！!，,\s]|请跳过我/u;
const timeAnswer = /(?:[零一二两三四五六七八九十百\d]+(?:点|时|号|分钟|小时)|\d{1,2}[:：]\d{2}|明早|明天|后天|今晚|周[一二三四五六日天])/u;
const placeAnswer = /(?:在|到|去|就选).{1,20}|(?:门口|广场|车站|入口|出口|咖啡馆|站台|门外|楼下|路口)/u;
const shortReply = /^(?:我)?(?:带了|没带|忘带了?|带好了|是的?|不是|有|没有|行|好[的啊呀]?|对|能|没|不|去|不去|算了|当然|可以|不行|同意|愿意|一起去|参加)[。.!！，,\s]*$/u;
const yesNo = /带(?:了|着|好)|没带|忘带|订[好过了]|买[好了]|没[买订]|已[经办]|没有|当然|可以|不行|同意|好[的啊呀]|愿意|一起去|参加/u;
const questionWords = new Intl.Segmenter("zh", { granularity: "word" });

// 只与当前子问比对，不能借相邻问题、称呼或“已经…了”等语气和时态词销账。
function sharesQuestionWord(part: InteractionPart, answer: string, source?: RoomTurn) {
  if (!source || source.turnId !== part.sourceTurnId || source.revision !== part.sourceRevision) return false;
  const question = source.content.slice(...part.sourceSpan).replace(/^.*?[，,](?=你|您)/u, "");
  for (const { segment, isWordLike } of questionWords.segment(question)) {
    if (!isWordLike || /^(?:已经|是否|有没有|没有|可以|愿意|能不能|今天|现在|[你您我他她们的了吗呢吧呀着过在也就还都能会想要有没是不已]+)$/u.test(segment)) continue;
    if (answer.includes(segment)) return true;
  }
  return false;
}
const uncertain = /不是说|别人说|有人说|刚才说|说过|问过|转述|听说|据说|他说|她说|替.{0,6}(?:答|说)|好像|也许|不知道|不确定|可能|大概|[?？]|[.…]{2}|^(?:嗯+|哦+|收到|知道了|听见了|听到了|明白了|好的?吧)[。!！\s]*$/u;

/** 每个回应子句独立核对目标、互见、来源修订和语义。无法消歧的短答不销账。 */
export function resolveInteractionParts(parts: readonly InteractionPart[], turn: RoomTurn, source?: RoomTurn): InteractionResolution[] {
  if (turn.deleted || turn.status !== "completed" || !turn.speakerRoleId || !turn.replyToTurnId ||
      !turn.witnesses.includes(turn.speakerRoleId)) return [];
  const open = parts.filter(p => p.sourceTurnId === turn.replyToTurnId && p.sourceRevision === (turn.replyToRevision ?? 1) &&
    p.targetId === turn.speakerRoleId && sharedWith(p.witnessIds, turn.witnesses) &&
    (p.initiatorId === "player" ? turn.audienceSnapshot?.playerWitnessed !== false : turn.witnesses.includes(p.initiatorId)));
  const resolved: InteractionResolution[] = [];
  let cursor = 0;
  for (const [ordinal, segment] of turn.segments.entries()) {
    if (segment.kind === "narration" || segment.otherSpeaker) continue;
    const start = segment.startOffset ?? turn.content.indexOf(segment.text, cursor);
    if (start < 0 || !turn.content.startsWith(segment.text, start)) continue;
    cursor = start + segment.text.length;
    for (const match of segment.text.matchAll(/[^，,。！!?？；;\n]+[，,。！!?？；;]*/gu)) {
      const text = match[0].trim();
      if (!text || uncertain.test(text)) continue;
      const declined = refusal.test(text);
      const topic = topicOf(text);
      const remaining = open.filter(p => !resolved.some(r => r.part === p));
      const exact = topic !== "other" ? remaining.filter(p => p.topicKey === topic) : [];
      const pool = exact.length ? exact : remaining;
      const types = new Set<InteractionPart["expectedAnswerType"]>();
      if (timeAnswer.test(text)) types.add("time");
      if (placeAnswer.test(text) && (!types.size || /在|门口|车站|站台/u.test(text))) types.add("place");
      const short = shortReply.test(text);
      if (short || yesNo.test(text) || declined) types.add("boolean");
      if (declined && pool.length === 1) types.add(pool[0]!.expectedAnswerType);
      if (pool.length === 1 && (exact.length || !types.size) && !/^(?:行|好|嗯)[。！!,，]*$/u.test(text))
        types.add("open");
      if (exact.length || /选|第[一二三四\d]|前者|后者/u.test(text)) types.add("choice");
      for (const type of types) {
        const fits = pool.filter(p => p.expectedAnswerType === type);
        if (fits.length !== 1 || (declined && !exact.length && remaining.length > 1) ||
            (topic !== "other" && !exact.length && fits[0]!.topicKey !== "other")) continue;
        if (type === "boolean" && !exact.length && !declined) {
          if (!short && !sharesQuestionWord(fits[0]!, text, source)) continue;
          if (/^(?:行|可以|同意|对)[。！!,，]*$/u.test(text) &&
              (open.length > 1 || (fits[0]!.kind === "question" && /^(?:行|同意)/u.test(text)))) continue;
        }
        const from = start + match.index;
        resolved.push({ part: fits[0]!, ordinal, span: [from, from + match[0].length],
          resolution: declined ? "declined" : "answered", confidence: exact.length ? "topic" : "unique" });
      }
    }
  }
  return resolved;
}
