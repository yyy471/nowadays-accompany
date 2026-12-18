import { qualifiesObservation, requiresIndependentEvidence } from "../../../../domain/dialogue-fact-classifier.js";
import { QUOTE_PAIRS } from "../../../../domain/dialogue-markup.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import { correctionSignal } from "../../recall-history-retrieval.js";
import { introducesExample, isLaterScene, mentionsInterval, startsWithSceneDate } from "../time-scope.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";

const indirect = /若|似乎|仿佛|多半|猜|说|提起|写着|传闻|回忆|记得|曾经|昨[天晚]|之前|上次|当时|早已|早就|梦见|将要|想|待会|稍后|即将|还要|可否|请你|约[好定在]|负责|[上下]个?(?:月|星期|周)|[明后](?:早|晚|天|年)/u;
const negative = /不|没|未|并非|\b(?:not|never)\b/iu;
const question = /[?？吗呢吧]/u;
const privateOrPermission = /同意|应允|答应|允许|接受|默认|承诺|好感|内心|心[想底情]|(?<![掌手])心[里中]|暗自|潜台词|喜欢|爱上/u;
// 任务结果只走目标证据校验，跨渠道送达要有对应的真实记录。
const outcome = /成功|失败|办妥|完成|做完|发(?:了)?(?:出去|过去)/u;
const otherAction = /(?<!当着)[你您](?:们)?(?:已|在|正|拿|到|坐|站|把|将|握)|(?:见|看到|看着|提醒|要求|吩咐)[你您]/u;
const reversal = /撤回|改口|改成|更正|作废|取消|说错|反悔|算了|不算数/u;
const arrival = /(?:抵达|到达|[走踏步迈进][进入到]|[来回赶跑]到|到了|身处|位于|站在|坐在|停在|置身|(?:我|咱|她|他)们?(?:还|仍然?|已经|现在)?在)(?:了|着|这家|那家)?$/u;
const movedAgain = /走进|走入|进入|回到|抵达|来到|离开|走出/u;
const letGo = /[交递][给到]|[放搁][下回到在]|[立靠]在|丢下|松开|还给|交还/u;

// 长引语可能被切成多个句段，只有第一个句段紧跟开引号。
function quotedUserText(text: string, offset: number): boolean {
  const head = text.slice(0, offset);
  return Object.entries({ ...QUOTE_PAIRS, "‘": "’" }).some(([open, close]) =>
    head.lastIndexOf(open) > head.lastIndexOf(close)) || head.split('"').length % 2 === 0;
}

/** 只保留最后一次明确换场以后的现场材料。角色台词和用户引用不属于现场演出。 */
export function indexEvidence(input: SceneExtractionInput, sources: ReadonlyMap<string, string>) {
  const parts = new Map<string, ReturnType<typeof segmentMessage>>();
  let previous = "";
  for (const [id, text] of sources) {
    if (id !== "R1") {
      // 一条消息也可能只写引导语。引文内的日期和改口均不能清除真实现场。
      const introduced = introducesExample(previous);
      previous = text;
      if (introduced) continue;
      if (isLaterScene(text) || correctionSignal(text) || /^\s*说错了?[，,。！!]/u.test(text)) parts.clear();
    }
    const segments = segmentMessage(text, input.preset.dialogueMode, [], input.roleName);
    parts.set(id, segments.filter(part => !part.otherSpeaker && (id === "R1"
      ? part.kind === "narration" : !quotedUserText(text, part.startOffset))));
  }
  return { sources, parts };
}
type Evidence = ReturnType<typeof indexEvidence>;

/** 问句须另有受话人和动作。追问真伪、记忆或来源仍是在核实前半句。 */
function beforeQuestion(text: string): string {
  if (!question.test(text)) return text;
  const last = /[，,；;]\s*(?:现在|这次|接下来)?[你您]([^，,；;]+)[?？吗呢][。！!]?$/u.exec(text);
  if (!last || /确认|确定|肯定|觉得|认为|知道|听|说|看见|看到|记|错|这样|这[件回]事|当真/u.test(last[1]!)) return "";
  return text.slice(0, last.index);
}

function indirectObservation(text: string, continuation = ""): boolean {
  return indirect.test(text) || /以前|曾做过|曾有过/u.test(text) || mentionsInterval(text) ||
    qualifiesObservation(text.replace(/[：:]$/u, ""), continuation);
}

/** 只比较后续实际叙述。台词、下一句的提议或追问都不能推翻已经交付的动作。 */
function followingEvents({ sources, parts }: Evidence, source: string, offset: number, sameActor: boolean): string {
  const events: string[] = [];
  let current = false;
  for (const [id, text] of sources) {
    if (source === id) current = true;
    if (!current || (sameActor && source !== "R1" && id === "R1")) continue;
    for (const segment of parts.get(id) ?? []) {
      const start = source === id ? Math.max(segment.startOffset, offset) : segment.startOffset;
      if (start >= segment.endOffset) continue;
      const tail = text.slice(start, segment.endOffset).split(/(?<=[。！？!?])/u);
      for (const sentence of tail) {
        for (const clause of beforeQuestion(sentence).split(/[，,；;]/u)) {
          if (indirectObservation(clause)) break;
          if (clause && !negative.test(clause)) events.push(clause);
        }
      }
    }
  }
  return events.join("\n");
}

function roleSubject(input: SceneExtractionInput, clause: string): boolean | undefined {
  if (/^(?:我|他|她)(?!们)/u.test(clause) || clause.startsWith(input.roleName)) return true;
  if (/^(?:你|您|用户|对方|大家|我们|他们|她们|两人)/u.test(clause) ||
      input.scene.present.some(p => p.kind !== "role" && clause.startsWith(p.name)) ||
      input.scene.characterProfiles.some(p => clause.startsWith(p.name))) return false;
}

function isActor(input: SceneExtractionInput, source: string, sentence: string, previous: string): boolean {
  if (source !== "R1") {
    if (/^我(?!们)/u.test(sentence)) return true;
    // “我走近一步，把书递给你”省略了同一个主语，不能把第三人的新动作接到“我”身上。
    return /^(?:又|再|随即|随后|然后|接着|顺手)?(?:[把将]|等你)/u.test(sentence) &&
      /(?:^|[，,；;])\s*我(?!们)[^，,；;]*[，,；;]\s*$/u.test(previous);
  }
  // 角色常省略主语。沿同一句向前找到最近一个明确主语，不接管配角或用户的后续动作。
  for (const clause of (previous + sentence).split(/[，,；;]/u).reverse()) {
    const actor = roleSubject(input, clause.trim());
    if (actor !== undefined) return actor;
  }
  return true;
}

/** 只有场记或当前时间的直接说明能改时钟。日期不能从约会、时长或某件事的期限里截取。 */
function sceneTime(source: string, clause: string, value: string): boolean {
  if (startsWithSceneDate(clause)) return source !== "R1" && /天|日|月|年|周|晚|午|晨|夜/u.test(value);
  const at = clause.indexOf(value);
  const prefix = clause.slice(0, at).trim();
  const suffix = clause.slice(at + value.length).trim();
  return /^(?:天色|时间|此时|现在|眼下|今天)?(?:已经?|刚刚?|正)?(?:是|到了?)?$/u.test(prefix) &&
    /^了?[。！!]?$/u.test(suffix) &&
    /^(?:今天|今日)?(?:清早|黄昏|黎明|破晓|[凌清早今]晨|[上中下]午|[早晚]上|[今傍]晚|[今深半]夜|夜[里间])?(?:[零一二两三四五六七八九十\d]+(?:[点时](?:半|[零一二三四五六七八九十\d]+分?)?|[:：]\d{2}))?$/u.test(value);
}

// 现场只保存 value，不保存它周围的引文。物名、目光落点或单独一个姿势不能覆盖已有的空间关系。
function hasSpatialReference(value: string): boolean {
  return /[\p{L}\d](?:[上下前后里外内旁侧边处间端沿角]|附近|对面|中央|边缘|周围|左右|之隔)[。！!]?$/u.test(value) ||
    /并肩|相对而|面对面|背对背|相隔|隔着|相距|紧挨|[坐站停放搁摆躺]在.+|[倚靠]着.+/u.test(value);
}

const seated = /(?:在|挨着|靠着|从)[^，,。；;！？]{1,20}(?:身[旁侧边]|怀[里中]|旁边|侧边|对面|[椅凳床榻]上)(?:稍稍|慢慢|缓缓|轻轻|重新)?坐(?:下|直)(?:了身子)?[。！!]?$/u;

function observedValue({ field, quote, value, source, name }: SceneChange, input: SceneExtractionInput,
  sentence: string, previous: string, tail: string) {
  const before = quote.slice(0, quote.indexOf(value));
  if (field === "location" || field === "subLocation") {
    if (source !== "R1" && !/^(?:我|咱|此刻|现在|走进|到达|抵达|来到)/u.test(sentence)) return false;
    return arrival.test(before) && !/^(?:旁的|附近的|门外的|方向|的照片)/u.test(tail) &&
      !/(?:等|要|让|请|希望|叫)(?:我|你|他|她|我们|他们)?(?:再)?(?:走进|到达|进入|抵达)/u.test(sentence) &&
      !movedAgain.test(tail);
  }
  if (field === "storyTime") return sceneTime(source, sentence, value);
  if (field === "spatialRelations" || field === "position") {
    if ((/[放搁坐躺蹲站停落]下[。！!]?$/u.test(value) && !seated.test(value)) ||
        /目光|视线|眼神|[看望瞥盯朝][向着]|扫过|望去|指向|指了指/u.test(sentence)) return false;
    if (field === "spatialRelations") return hasSpatialReference(value) || seated.test(value);
  }
  if (field === "weather") return /雨|雪|风|晴|阴|云|雷|雾|霜|冰雹|天色|阳光|天气/u.test(value);
  if (field === "tone") return /气氛|氛围|语气|口气|声调|语调|声线|声音|语速/u.test(quote);
  if (field === "appearance" || field === "clothing") {
    return !!name && quote.includes(name) && input.scene.characterProfiles.some(p => p.status === "present" && p.name === name);
  }
  if (field === "position" || field === "action" || field === "holding" || field === "release") {
    if (!isActor(input, source, sentence, previous)) return false;
    if (field === "release") {
      const kind = source === "R1" ? "role" : "protagonist";
      const held = input.scene.present.find(p => p.kind === kind)?.holding;
      // 只能清空本人确实持有、且本次交出的同一件物品。不根据别人伸手或愿望清空。
      return !!held && !/[、，,和及]/u.test(held) && letGo.test(quote) &&
        (value === held || (value.length >= 2 && held.endsWith(value)));
    }
    if (field === "holding") return !letGo.test(tail) &&
      /握|持|拿|捧|提着|抱|拎|攥|夹着|托着|手上|手中|手里|接过/u.test(quote);
    if (field === "position") return !/把|将|放下|搁下|手指|指尖/u.test(sentence) &&
      (seated.test(value) || arrival.test(before) || (hasSpatialReference(value) && /在|靠|坐|站|倚|躺|蹲|停|挨/u.test(quote)));
  }
  return true;
}

export function validEvidence(input: SceneExtractionInput, change: SceneChange, evidence: Evidence): boolean {
  const { field, quote, source, value } = change;
  const { sources, parts } = evidence;
  const text = sources.get(source);
  if (!text || !quote.includes(value) || !/[\p{L}\p{N}]/u.test(value)) return false;
  const index = text.indexOf(quote);
  if (index < 0 || text.indexOf(quote, index + 1) >= 0) return false;
  const marker = quote.startsWith("*") && quote.endsWith("*") ? 1 : 0;
  const start = index + marker;
  const end = index + quote.length - marker;
  const part = parts.get(source)?.find(segment =>
    start >= segment.startOffset && end <= segment.endOffset);
  if (!part) return false;
  // 引文可带前因和追问。证据只取值所在的分句与引文的交集，不能借隔壁的动词或主语。
  const at = index + quote.indexOf(value);
  const until = at + value.length;
  if (at < start || until > end || quote.indexOf(value, quote.indexOf(value) + 1) >= 0) return false;
  const left = (text.slice(0, at).match(/[^。！？!?]*$/u)?.[0] ?? "").replace(/^[”」』’*\s]+/u, "");
  const right = /[。！？!?]$/u.test(value) ? "" : text.slice(until, part.endOffset).match(/^[^。！？!?\n]*[。！？!?]?/u)?.[0] ?? "";
  const line = left + value + right;
  const direct = beforeQuestion(line);
  if (!direct || direct.length < left.length + value.length) return false;
  if (startsWithSceneDate(line) && !isLaterScene(direct)) return false;
  const before = left.match(/[^，,；;]*$/u)?.[0] ?? "";
  const after = right.split(/[，,；;]/u, 1)[0]!;
  const previous = left.slice(0, left.length - before.length);
  const continuation = right.slice(after.length);
  const clause = (before + value + after).trim().replace(/^\*/u, "");
  const contextBefore = previous.replace(/^(赶在|抢在|在)([^，,；;。！？]{2,48})之前([，,])/u, "$1$2$3");
  if (question.test(clause) || negative.test(clause) ||
      indirectObservation(contextBefore + clause, continuation) || privateOrPermission.test(direct) ||
      requiresIndependentEvidence(direct) || outcome.test(clause) || reversal.test(text.slice(start)) || otherAction.test(clause)) return false;
  if (source === "R1" && (field === "action" || field === "note") && /已[经]?/u.test(clause)) return false;
  if (negative.test(previous.replaceAll("不得不", "")) && !(source === "R1" && (field === "tone" || roleSubject(input, clause)))) return false;
  const rest = direct.slice(left.length + value.length + after.length);
  if (negative.test(rest) && (source !== "R1" || /其实|并非|根本|实际上/u.test(rest))) return false;
  const proof = text.slice(Math.max(start, at - before.length), Math.min(end, until + after.length));
  const tail = field === "holding" || field === "location" || field === "subLocation"
    ? followingEvents(evidence, source, until, field === "holding") : "";
  // “站在窗边看向门外”只有窗边是站位。检查指向时读到候选末尾，不能借后面的动作，也不能被它抹掉。
  const context = field === "position" || field === "spatialRelations" ? (before + value).trim() : clause;
  return observedValue({ ...change, quote: proof }, input, context, previous, tail);
}

export function evidenceOffset(change: SceneChange, sources: ReadonlyMap<string, string>): number {
  let offset = 0;
  for (const [source, text] of sources) {
    if (source === change.source) return offset + text.indexOf(change.quote) + change.quote.indexOf(change.value);
    offset += text.length;
  }
  return -1;
}

export function finalContactAction(input: SceneExtractionInput, change: SceneChange, evidence: Evidence): SceneChange {
  if (change.field !== "action" || !/按|抵|握|牵|抓|拉住|扣住|搭在|扶住|搂住|抱住/u.test(change.value)) return change;
  const { source } = change;
  const text = evidence.sources.get(source)!;
  const end = text.indexOf(change.quote) + change.quote.indexOf(change.value) + change.value.length;
  const release = /(?:[把将](?:你的?|自己的?)?手(?:指|掌)?从[^，,。！？；;\n]{1,16}移开)|(?:从[你您]?的?(?:手腕|腕间|手背|掌心|胸前|怀中|手心)[上里处]?(?:自然|轻轻|缓缓|慢慢)?|手指|指尖|双手|手掌|手)?(?:[收抽]了?回[来去]?(?:背在身后)?|松开了?(?:你的?)?(?:手腕|手指|手)?|移开了?(?:手指|手))/gu;
  let last = change;
  for (const match of text.slice(end).matchAll(release)) {
    const value = match[0];
    const until = end + match.index + value.length;
    const clause = text.slice(0, until).split(/[，,。！？；;\n]/u).at(-1)!;
    const explicitHand = /手|指|腕|臂|掌|胸前|怀中/u.test(clause);
    if (!explicitHand && (!/手|掌|腕|胸前/u.test(change.quote) || !/^(?:[，,。！？；;*\s]|$)/u.test(text.slice(until)))) continue;
    if (/^(?:了)?(?:视线|目光|话|衣|领|绳|门|杯)/u.test(text.slice(until))) continue;
    const candidate = { ...change, value, quote: value };
    if (validEvidence(input, candidate, evidence)) last = candidate;
  }
  return last;
}

/**
 * 明确交出只由原持有者的本人原句证明，不用接收方的候选推断。
 * 只处理最后一条本人原文中唯一的直接交接。递到身旁、只伸手和交出别的物品都不清空。
 */
export function explicitHandoff(source: string, evidence: Evidence): SceneChange | null {
  const text = evidence.sources.get(source);
  if (!text) return null;
  const matches = [...text.matchAll(/[把将]([^，,。！？!?\n]{2,48})[交递](?:给你|到你手[中里上])/gu)];
  const transfer = matches[0];
  if (matches.length !== 1 || !transfer || /拿回|接回|收回|取回/u.test(text.slice(transfer.index))) return null;
  return { field: "release", source, quote: transfer[0], value: transfer[1]! };
}
