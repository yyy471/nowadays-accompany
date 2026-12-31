import { qualifiesObservation, requiresIndependentEvidence } from "../../../../domain/dialogue-fact-classifier.js";
import { QUOTE_PAIRS } from "../../../../domain/dialogue-markup.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import { OBSERVABLE_MOOD_CARRIER } from "../../../../domain/scene-field-overlay.js";
import { sceneMovingActor, type SceneMovingActor } from "../../../../domain/scene-ledger.js";
import { correctionSignal } from "../../recall-history-retrieval.js";
import { introducesExample, isLaterScene, mentionsInterval, startsWithSceneDate } from "../time-scope.js";
import { releaseInSource } from "./release.js";
import { heldBySource } from "./holding.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";

const indirect = /若|似乎|仿佛|多半|猜|说|提起|写着|传闻|回忆|记得|曾经|昨[天晚]|之前|上次|当时|早已|早就|梦见|将要|想|待会|稍后|即将|还要|可否|请你|约[好定在]|负责|[上下]个?(?:月|星期|周)|[明后](?:早|晚|天|年)/u;
const negative = /不|没|未|并非|\b(?:not|never)\b/iu;
const question = /[?？]|[吗呢吧](?=$|[\s，,。.!！；;])/u;
const privateOrPermission = /同意|应允|答应|允许|接受|默认|承诺|好感|内心|心[想底情]|(?<![掌手])心[里中]|暗自|潜台词|喜欢|爱上/u;
// 任务结果只走目标证据校验，跨渠道送达要有对应的真实记录。
const outcome = /成功|失败|办妥|完成|做完|发(?:了)?(?:出去|过去)/u;
const otherAction = /(?<!当着)[你您](?:们)?(?:已|在|正|拿|到|坐|站|把|将|握)|(?:见|看到|看着|提醒|要求|吩咐)[你您]/u;
const reversal = /撤回|改口|改成|更正|作废|取消|说错|反悔|算了|不算数/u;
const arrive = /抵达|到达|[走踏步迈进][进入到]|[来回赶跑]到|到了/u;
const move = new RegExp(arrive.source + "|离开|走出", "u");
const posture = /站在|坐在|停在/u;
const situated = new RegExp(posture.source + "|身处|位于|置身", "u");
const suffix = "(?:了|着|这家|那家)?";
const arrival = new RegExp("(?:" + arrive.source + "|" + situated.source +
  "|[我咱她他]们?(?:还|仍然?|已经|现在)?在)" + suffix + "$", "u");
const placePredicate = new RegExp("(?:" + move.source + "|" + situated.source + "|(?<!现)在)" + suffix, "gu");
const movementBefore = new RegExp("(?:" + move.source + ")" + suffix + "$", "u");
const eventBreak = /[。！？!?\n，,；;]|随后|接着|然后|转身|起身|迈步/gu;
export const sightLine = /目光|视线|眼神|[看望瞥盯朝][向着]|扫过|望去|指向|指了指/u;

// 长引语可能被切成多个句段，只有第一个句段紧跟开引号。
function userQuoteScanner(text: string) {
  // 句段按原文位置递增。只扫描新增的前缀，避免每段都重扫整篇长文。
  const pairs: Readonly<Record<string, string>> = { ...QUOTE_PAIRS, "‘": "’" };
  const pending = new Set<string>();
  let cursor = 0;
  return (offset: number) => {
    while (cursor < offset) {
      const char = text[cursor++]!;
      if (pending.delete(char)) continue;
      const closing = char === '"' ? char : pairs[char];
      if (closing) pending.add(closing);
    }
    return pending.size > 0;
  };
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
    const quoted = userQuoteScanner(text);
    parts.set(id, segments.filter(part => !part.otherSpeaker && (id === "R1"
      ? part.kind === "narration" : !quoted(part.startOffset))));
  }
  const places = [...sources].flatMap(([id, text], index) =>
    indexPlaces(input, id, index, text, parts.get(id) ?? []));
  return { sources, parts, places };
}
export type Evidence = ReturnType<typeof indexEvidence>;

/** 相对编号顺序和偏移均取宿主原文。区间右端不含，分句号只在同一条消息内比较。 */
export function spanAt(sourceIndex: number, text: string, valueStart: number, valueEnd: number) {
  const prefix = text.slice(0, valueStart);
  return {
    sourceIndex, valueStart, valueEnd, clauseIndex: prefix.match(eventBreak)?.length ?? 0,
    isExplicitMovement: movementBefore.test(prefix),
  };
}

export function evidenceSpan(change: SceneChange, sources: ReadonlyMap<string, string>) {
  const text = sources.get(change.source)!;
  const start = text.indexOf(change.quote) + change.quote.indexOf(change.value);
  return spanAt([...sources.keys()].indexOf(change.source), text, start, start + change.value.length);
}

type Span = ReturnType<typeof spanAt>;
interface PlaceEvent extends Span {
  source: string;
  /** 指代的先行项包含配角，实际有权更新地点的主体另行收窄。 */
  subjects: readonly SceneMovingActor[];
  actors: readonly SceneMovingActor[];
  arrival: boolean;
  posture: boolean;
}

export function beforeRelocation(span: Span, kind: SceneMovingActor, places: readonly PlaceEvent[]): boolean {
  return places.some(move => move.isExplicitMovement && move.actors.includes(kind) &&
    (span.sourceIndex < move.sourceIndex || (span.sourceIndex === move.sourceIndex &&
      span.clauseIndex < move.clauseIndex && span.valueEnd <= move.valueStart)));
}

/** 单人站位不能引用同一句中配角的姿势，包括省略了上个分句主语的连续描述。 */
export function misplacedPosture(evidence: Evidence, source: string, start: number, end: number): boolean {
  return evidence.places.some(p => p.source === source && p.posture &&
    p.valueStart < end && start < p.valueEnd &&
    !p.actors.includes(source === "R1" ? "role" : "protagonist"));
}

// 先定位主语再核对来源。不能把前句明确点名的两个配角在省略或改用代词后变为角色和主角。
function placeSubjects(input: SceneExtractionInput, source: string, head: string, previous: PlaceEvent | undefined,
  sentenceStart: number, isPosture: boolean): readonly SceneMovingActor[] {
  const clauses = head.split(eventBreak);
  const modifiers = /^(?:又|再|随即|慢慢|缓缓|已经|终于|重新|一起|一同|独自|一个人|都|刚刚?|此刻|现在|仍然?|还|\s)+/u;
  const speaker = source === "R1" ? "role" : "protagonist";
  for (let i = clauses.length - 1; i >= 0; i--) {
    const clause = clauses[i]!.trim().replace(modifiers, "");
    if (!clause) continue;
    const direct = i === clauses.length - 1;
    if ((!direct || isPosture) && clause.match(placePredicate)) return previous?.subjects ?? [];
    if (previous && previous.valueStart >= sentenceStart) {
      const pronoun = /^(两人|二人|他|她)/u.exec(clause)?.[0];
      if (pronoun && !clause.slice(pronoun.length).replace(modifiers, "")) {
        const count = pronoun === "两人" || pronoun === "二人" ? 2 : 1;
        return previous.subjects.length === count ? previous.subjects : [];
      }
    }
    const kinds = new Set<SceneMovingActor>();
    for (const term of clause.split(/[和与及、跟]/u)) {
      const subject = /^(众人|大家|所有人|全员|一行人|我们|咱们|两人|二人|[我你您她他](?!们))/u.exec(term)?.[0]
        ?? [input.roleName, ...input.scene.present.map(p => p.name)].find(name => name && term.startsWith(name));
      if (!subject || (direct && term.slice(subject.length).replace(modifiers, ""))) return [];
      if (/^(众人|大家|所有人|全员|一行人)$/u.test(subject)) return ["role", "protagonist",
        ...input.scene.present.filter(person => person.kind === "npc").map(sceneMovingActor)];
      if (/^(我们|咱们|两人|二人)$/u.test(subject)) return ["role", "protagonist"];
      const named = input.scene.present.find(person => person.name === subject);
      const kind = subject === "我" ? speaker : subject === "你" || subject === "您"
        ? (speaker === "role" ? "protagonist" : "role")
        : subject === input.roleName || subject === "她" || subject === "他" ? "role"
        : named && sceneMovingActor(named);
      if (!kind) return [];
      kinds.add(kind);
    }
    return [...kinds];
  }
  if (/随后|接着|然后/u.test(head)) return previous?.subjects ?? [];
  return isPosture && source === "R1" ? ["role"] : [];
}

/** 用同一套已发布旁白、否定和转述边界建立换场索引。无主或被否定的句子只能排除候选。 */
function indexPlaces(input: SceneExtractionInput, source: string, sourceIndex: number, text: string,
  parts: ReturnType<typeof segmentMessage>): PlaceEvent[] {
  const result: PlaceEvent[] = [];
  // 预先切分原文，长段旁白中的每个地点只扫描到下一谓语或句界。
  const breaks = [...text.matchAll(eventBreak)];
  const lastCorrection = [...text.matchAll(new RegExp(reversal.source, "gu"))].at(-1)?.index ?? -1;
  let clauseIndex = 0, sentenceStart = 0, sentenceEnd = -1, directEnd = -1;
  for (const part of parts) {
    const predicates = [...part.text.matchAll(placePredicate)];
    for (const [i, match] of predicates.entries()) {
      const start = part.startOffset + match.index;
      while (clauseIndex < breaks.length && breaks[clauseIndex]!.index < start) {
        const separator = breaks[clauseIndex++]!;
        if (/[。！？!?\n]/u.test(separator[0])) sentenceStart = separator.index + 1;
      }
      if (start >= sentenceEnd) {
        sentenceEnd = start + text.slice(start, part.endOffset).match(/^[^。！？!?\n]*[。！？!?]?/u)![0].length;
        const line = text.slice(sentenceStart, sentenceEnd).replace(/^[”」』’*\s]+/u, "");
        const direct = beforeQuestion(line);
        directEnd = !negative.test(direct) && !indirectObservation(direct) && !requiresIndependentEvidence(direct)
          ? sentenceEnd - line.length + direct.length : -1;
      }
      const valueStart = start + match[0].length;
      const until = Math.min(breaks[clauseIndex]?.index ?? part.endOffset,
        part.startOffset + (predicates[i + 1]?.index ?? part.text.length));
      const gaze = text.slice(valueStart, until).search(sightLine);
      const valueEnd = gaze < 0 ? until : valueStart + gaze;
      const isPosture = posture.test(match[0]);
      const previous = result.at(-1);
      let subjects: readonly SceneMovingActor[] = [];
      if (valueStart <= directEnd && start > lastCorrection) {
        if (previous?.clauseIndex === clauseIndex) {
          if (isPosture) subjects = previous.subjects;
        } else {
          const prior = breaks[clauseIndex - 3];
          const head = text.slice(Math.max(sentenceStart, prior ? prior.index + prior[0].length : 0), start);
          subjects = placeSubjects(input, source, head.replace(/^[”」』’*\s]+/u, ""), previous, sentenceStart, isPosture);
        }
      }
      const actors = subjects.includes(source === "R1" ? "role" : "protagonist") ? subjects : [];
      result.push({ source, sourceIndex, clauseIndex, valueStart, valueEnd, subjects, actors,
        isExplicitMovement: move.test(match[0]), arrival: !/^(离开|走出)/u.test(match[0]), posture: isPosture });
    }
  }
  return result;
}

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
          // 剥离句首连接词（如“不久后”“不过”）再判否定，避免把含“不”字的时间/转折连接词误当作否定句过滤。
          if (clause && !negative.test(stripLeadingConnectors(clause))) events.push(clause);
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
  // 角色常省略主语。先看原称呼，再越过句首连接词找主语，不能把“随后某人……”接回角色本人。
  for (const clause of (previous + sentence).split(/[，,；;]/u).reverse()) {
    const actor = roleSubject(input, clause.trim()) ?? roleSubject(input, stripLeadingConnectors(clause));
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

const handCarryVerb = /(?:拿着|握着|拎着|提着|举着|端着|捧着|夹着|捡起|拾起|拿起|放下|搁下|递给|递来|掏出)[^，,。；;！？]{0,4}$/u;
const wearVerbBefore = /(?:穿|身着|披|戴|系|套|换上|脱下|解下|褪下)(?:着|了|上)?(?:一[件条双顶身副只])?[^，,。；;！？]{0,6}$/u;
const garmentNoun = /衣|衫|裙|裤|袍|袄|褂|袖|领|帽|鞋|靴|袜|围巾|斗篷|大衣|外套|马甲|西装|制服|礼服|睡衣|长袍|旗袍|夹克|毛衣|衬衫|风衣|披肩|背心|手套|领带|发带|耳环|项链|戒指|眼镜|墨镜/u;
const appearanceFeature = /头发|长发|短发|黑发|白发|金发|红发|银发|卷发|直发|马尾|刘海|发丝|发梢|发尾|鬓发|眼眸|眼睛|眼神|眉眼|眉毛|面容|脸庞|脸颊|脸色|面色|唇色|嘴唇|肤色|皮肤|泪痣|伤疤|疤痕|胡须|胡茬|耳垂|鼻梁|身材|身形|个子|高挑|瘦削|清瘦|模样|长相|面貌|容貌|轮廓|气色|苍白|黝黑|消瘦|精瘦|圆脸|瓜子脸|丹凤眼|桃花眼|雀斑|皱纹/u;
const fixedEnvNoun = /墙|窗|门|桌|椅|柜|床|架|灯|台|梁|柱|地|屋|房|厅|院|园|廊|桥|路|树|花|草|河|湖|海|山|碑|牌|招牌|陈设|布置|布局|装修|木|石|砖|铁|玻璃|纸|毯|钟|堤|棚|栏杆|亭|梯|镜|画|图|帘|屏风/u;
const personalAction = /(?:捡起|拾起|拿起|放下|递给|递来|掏出|伸手|点头|摇头|转身|抬头|低头|眨眼|皱眉|微笑|叹气|走近|离开|拿起|拿过|抓起|举起|推开|合上)/u;
const observableMoodAdj = /(?:缓和|柔和|舒展|紧绷|僵硬|凝重|阴沉|平静|冷淡|严肃|发白|发红|泛红|涨红|微沉|一沉|一滞|一愣|发亮|黯淡|微松|放松|松弛|不悦|泛冷|转暖|略显紧张|有些紧张|微变)/u;
const privateMentalMood = /(?:暗恋|心动|倾心|动心|爱慕|思念|想念|怀念|嫉妒|羡慕|愧疚|心虚|后悔|憎恨|怨恨|厌恶|憎恶|恐惧|害怕|盘算|谋划|算计|报复|掩盖|隐藏|藏起|压抑|得意|窃喜|暗喜|感到|觉得|心头|心中|心下|内心|心里|心底|心想|心情|暗自|潜台词|好感|喜欢|爱上)/u;
const observerVerb = /(?:看到|看见|见到|见|发现|望着|看着|盯着|注意到|察觉到|瞥见|听见|听到|瞧见|瞄见|眼见)/u;

const nonRoleSubjectNoun = /(?:路人|陌生人|访客|男子|女子|男人|女人|男孩|女孩|老人|小孩|孩子|店员|服务员|老板|客人|同伴|朋友|同事|手下|亲戚|家人|有人|别人|旁人|众人|大家|对方|你|您|用户)/u;
const leadingConnectors = /^(?:随后|随即|然后|接着|片刻后|不久后|一会儿后|紧接着|此时|这时|于是|便|就|又|也|却|但|不过|只见|顺手|刚刚|刚|已经|重新|直接|慢慢|轻轻|快步|转身|进屋|起身|先|再|才|立刻|马上|顿时|很快|突然|忽然|渐渐|逐步|转眼)[，,\s]*/u;
const putOnAttireVerb = /(?:换上|换回|穿回|重新穿上|穿上|披上|套上|系上|穿着|身着)/u;
const laterAttireRemoved = /(?:脱下|脱掉|脱了|褪下|解下|换下|扯下)/gu;
const attireValueForbidden = /[，,；;。！？!?]|只剩|没穿|脱下|脱掉|脱了|褪下|解下|换下|扯下|走向|走进|走出|前往|离开|推门|起身|坐下|站起|拿起|放下|递给|回头|转身|跑向|赶往|去往/u;
const attireTailAllowed = /^[服装束物裳子儿套身件条双顶副只。！!）)》”」』\s]*$/u;
const garmentNounGlobal = new RegExp(garmentNoun.source, "gu");
const npcArriveVerb = /(?:走进|进来|走了进来|推门而入|推门进来|来到|步入|迈入|走过来|过来|赶来|出现在|回到|进门|抵达|到达)/u;
const npcLeaveVerb = /(?:离开|离开了|走出|走了出去|出门|转身离开|转身离去|离去|退下|退了出去|告辞|回去了|(?<![拿带搬抱取买借抢偷收撤端提拎拖拉牵送领赶撵推])走了(?![进过来近上到]))/u;
const npcObserverVerb = /(?:看着|望着|盯着|目送|看见|看到|见到|听见|听到|注视着|瞅着)/u;
const npcImposterBefore = /(?:叫|名叫|同名|像|似|扮成|冒充|自称)\s*$/u;
const npcImposterAfter = /^的?(?:陌生人|路人|朋友|亲戚|弟弟|哥哥|妹妹|姐姐|父亲|母亲|儿子|女儿|同事|手下|徒弟|师父|家人|同伴|客人|访客)/u;

function stripLeadingConnectors(text: string): string {
  let out = text.trim();
  for (;;) {
    const next = out.replace(leadingConnectors, "");
    if (next === out) return out;
    out = next;
  }
}

function hasUnnegatedMatch(tail: string, pattern: RegExp): boolean {
  for (const m of tail.matchAll(pattern)) {
    const prefix = tail.slice(Math.max(0, m.index - 6), m.index).trim();
    if (/(?:没有|没|未|并未|并没|不曾|不会|别|不要|不肯|不愿|不)$/u.test(prefix)) continue;
    return true;
  }
  return false;
}

function isConfirmedRoleAttireActor(
  input: SceneExtractionInput,
  sentence: string,
  previous: string,
  verbIndexInClause: number,
): boolean {
  const clausePrefix = stripLeadingConnectors(sentence.slice(0, Math.max(0, verbIndexInClause)));
  const fullPrefix = (previous + clausePrefix).trim();
  if (nonRoleSubjectNoun.test(clausePrefix)) return false;
  if (input.scene.characterProfiles.some(p => clausePrefix.includes(p.name))) return false;
  // 若本分句开头出现非角色名的未知人物词（如“路人换上毛衣”），必须拒绝，绝不回落为 true。
  const bareSubject = clausePrefix
    .replace(/(?:在[^，,；;]{1,12}|把[^，,；;]{1,12}|将[^，,；;]{1,12}|从[^，,；;]{1,12}|(?:进屋|回屋|回房|起身|转身|擦干|洗漱|淋雨)后)/gu, "")
    .trim();
  if (bareSubject) {
    const knownRole = bareSubject === "我" || bareSubject === "她" || bareSubject === "他" ||
      bareSubject.startsWith(input.roleName) || bareSubject.endsWith(input.roleName);
    if (!knownRole && /^[\p{Script=Han}]{1,4}$/u.test(bareSubject)) return false;
  }
  const hasPresentNpc = input.scene.characterProfiles.some(p => p.status === "present") ||
    input.scene.present.some(p => p.kind === "npc");
  // 若分句仅用第三人称代词（如“他换上毛衣”）且现场有其他在场配角又无本角色名/第一人称锚定，视为身份不明而拒绝。
  const anchoredByRole = fullPrefix.includes(input.roleName) || /(?:^|[，,；;\s])我(?!们)/u.test(fullPrefix);
  if (!anchoredByRole && hasPresentNpc && /(?:^|[，,；;\s])[他她](?!们)/u.test(clausePrefix || fullPrefix)) {
    return false;
  }
  // 沿同句向前寻找明确主语；若全句省略主语且现场无其他在场配角、分句前亦无陌生人物词，按 R1 角色省略主语放行。
  for (const part of (previous + sentence).split(/[，,；;]/u).reverse()) {
    const lead = stripLeadingConnectors(part);
    if (!lead) continue;
    if (nonRoleSubjectNoun.test(lead)) return false;
    if (lead.startsWith(input.roleName) || /^我(?!们)/u.test(lead)) return true;
    if (/^[他她](?!们)/u.test(lead)) return !hasPresentNpc;
    if (input.scene.present.some(p => p.kind !== "role" && lead.startsWith(p.name)) ||
        input.scene.characterProfiles.some(p => lead.startsWith(p.name))) return false;
  }
  return !bareSubject && !hasPresentNpc;
}

function observedValue({ field, quote, value, source, name }: SceneChange, input: SceneExtractionInput,
  sentence: string, previous: string, tail: string, sameSentenceAfter = "") {
  const before = quote.slice(0, quote.indexOf(value));
  if (field === "location" || field === "subLocation") {
    return arrival.test(before) && !/^(?:旁的|附近的|门外的|方向|的照片)/u.test(tail) &&
      !/(?:等|要|让|请|希望|叫)(?:我|你|他|她|我们|他们)?(?:再)?(?:走进|到达|进入|抵达)/u.test(sentence);
  }
  if (field === "storyTime") return sceneTime(source, sentence, value);
  if (field === "spatialRelations" || field === "position") {
    if ((/[放搁坐躺蹲站停落]下[。！!]?$/u.test(value) && !seated.test(value)) ||
        sightLine.test(sentence)) return false;
    if (field === "spatialRelations") return hasSpatialReference(value) || seated.test(value);
  }
  if (field === "weather") return /雨|雪|风|晴|阴|云|雷|雾|霜|冰雹|天色|阳光|天气/u.test(value);
  if (field === "tone") return /气氛|氛围|语气|口气|声调|语调|声线|声音|语速/u.test(quote);
  if (field === "fixedAppearance") {
    // 固定陈设必须校验目标值自身属于环境/构造特征，排除“在门口捡起红伞”这类瞬时人物动作。
    return !/^(?:他|她|我|你|众人)?(?:轻轻|慢慢|缓缓)?(?:点|摇|转|抬|低|垂|笑|叹|眨|皱|伸|收|走|跑|坐|站|捡|拾|拿|握|拎|提|递|放|掏)/u.test(value) &&
      !personalAction.test(value) &&
      fixedEnvNoun.test(value);
  }
  if (field === "attire") {
    if (source !== "R1") return false;
    if (handCarryVerb.test(before)) return false;
    // value 自身必须明确是衣物短语，排除吞入后续脱衣/移动/动作子句（如“毛衣后又脱了”“毛衣走向车站”）。
    if (attireValueForbidden.test(value)) return false;
    const garmentMatches = [...value.matchAll(garmentNounGlobal)];
    const lastGarment = garmentMatches.at(-1);
    if (!lastGarment) return false;
    const afterLastGarment = value.slice(lastGarment.index + lastGarment[0].length);
    if (!attireTailAllowed.test(afterLastGarment)) return false;
    const verbMatch = putOnAttireVerb.exec(before) ?? putOnAttireVerb.exec(value);
    if (!verbMatch) return false;
    const verbOffset = putOnAttireVerb.test(before)
      ? sentence.indexOf(before) + verbMatch.index
      : sentence.indexOf(value) + verbMatch.index;
    if (!isConfirmedRoleAttireActor(input, sentence, previous, Math.max(0, verbOffset))) return false;
    // 同轮后文（含被 value 尾段吞入的动作）若把刚换上的衣物又脱掉/换下，则轮末不再穿着该衣物。
    if (hasUnnegatedMatch(value + tail, laterAttireRemoved)) return false;
    return true;
  }
  if (field === "npcArrive" || field === "npcLeave") {
    // 与 prompt.ts 保持完全一致的可见档案集合（仅前 12 个已登记配角）。
    const visibleProfiles = input.scene.characterProfiles.slice(0, 12);
    if (!name || !visibleProfiles.some(p => p.name === name)) return false;
    const fullSentence = previous + sentence;
    const nameAt = fullSentence.lastIndexOf(name);
    if (nameAt < 0) return false;
    // 拦截“一个也叫老周的陌生人”“老周的弟弟”等非本人指称。
    const beforeName = fullSentence.slice(Math.max(0, nameAt - 8), nameAt);
    const afterName = fullSentence.slice(nameAt + name.length);
    if (npcImposterBefore.test(beforeName) || npcImposterAfter.test(afterName)) return false;
    const between = afterName;
    const valuePos = between.indexOf(value);
    if (valuePos < 0) return false;
    const gapBeforeValue = between.slice(0, valuePos);
    // 拦截“老周看着沈砚离开了”等旁观他人动作，以及“老周放下东西，随后沈砚离开了”等带连接词的主语切换。
    if (npcObserverVerb.test(gapBeforeValue)) return false;
    const clauseLead = stripLeadingConnectors(sentence);
    const otherActorInGap =
      gapBeforeValue.includes(input.roleName) ||
      nonRoleSubjectNoun.test(gapBeforeValue) ||
      visibleProfiles.some(p => p.name !== name && gapBeforeValue.includes(p.name));
    const switchedToOther =
      otherActorInGap || (
        !clauseLead.startsWith(name) && (
          nonRoleSubjectNoun.test(clauseLead.slice(0, 4)) ||
          clauseLead.startsWith(input.roleName) ||
          input.scene.present.some(p => p.name !== name && clauseLead.startsWith(p.name)) ||
          visibleProfiles.some(p => p.name !== name && clauseLead.startsWith(p.name))
        )
      );
    if (switchedToOther) return false;
    const clauseText = before + value;
    if (field === "npcArrive") {
      if (!npcArriveVerb.test(clauseText)) return false;
      // 若同一配角在同轮后文明确离场（如“老周推门进来，转身离开了”），仅报到场无效。
      if (tail && hasUnnegatedMatch(tail, new RegExp(npcLeaveVerb.source, "gu"))) return false;
      return true;
    }
    // 防止从“老周走了进来”中截出“走了”误判为离场，且必须连同 before 一起核对以拦截“拿走了/带走了”。
    if (/走进|进来|走了进来|步入|迈入/u.test(sentence) && /^走了/u.test(value)) return false;
    if (!npcLeaveVerb.test(clauseText)) return false;
    if (tail && hasUnnegatedMatch(tail, new RegExp(npcArriveVerb.source, "gu"))) return false;
    return true;
  }
  if (field === "appearance" || field === "clothing") {
    if (!name || !quote.includes(name) || !input.scene.characterProfiles.some(p => p.status === "present" && p.name === name)) return false;
    if (handCarryVerb.test(before)) return false;
    return field === "clothing"
      ? garmentNoun.test(value) || wearVerbBefore.test(before)
      : appearanceFeature.test(value) || appearanceFeature.test(before.slice(-8) + value);
  }
  // release 已按原持有者、精确物名和整段末态单独核实。
  if (field === "mood") {
    const cleanClause = stripLeadingConnectors(sentence);
    // 整条宿主分句（涵盖 hostBefore 与 value 本身）凡含观察动词，一律禁止把被观察对象的神情归属观察者（防截短引文或将整句观察并入 value）。
    const hostBefore = stripLeadingConnectors(sentence.slice(0, sentence.indexOf(value)));
    if (observerVerb.test(sentence)) return false;
    const otherNames = [
      ...(source === "R1" ? [] : [input.roleName]),
      ...input.scene.present.filter(p => p.kind !== (source === "R1" ? "role" : "protagonist")).map(p => p.name),
      ...input.scene.characterProfiles.map(p => p.name),
    ].filter(name => name && (source !== "R1" || name !== input.roleName));
    if (otherNames.some(name => cleanClause.startsWith(name) || hostBefore.startsWith(name) || value.includes(name)) ||
        new RegExp("^" + nonRoleSubjectNoun.source, "u").test(cleanClause)) {
      return false;
    }
    // R1 中若 value 前的裸主语或 value 自身开头是未登记的第三方人名（如“阿南皱起眉头”），同样拒绝归属角色本人。
    if (source === "R1") {
      const bareLead = hostBefore.replace(/(?:微微|轻轻|慢慢|缓缓|突然|忽然|立刻|马上|顿时|不禁|不由得?|略显|有些|显得|一时|正|在|也|又|仍|还)+$/gu, "").trim();
      if (bareLead && !/^(?:我|她|他|本人|自己)/u.test(bareLead) && !bareLead.startsWith(input.roleName) && /^[\p{Script=Han}]{2,4}$/u.test(bareLead)) {
        return false;
      }
      const valBeforeCarrier = value.split(OBSERVABLE_MOOD_CARRIER)[0]?.trim() ?? "";
      if (valBeforeCarrier && !/^(?:我|她|他|本人|自己|微微|轻轻|慢慢|略显|有些|一时|仍|还|也|又)/u.test(valBeforeCarrier) &&
          !valBeforeCarrier.startsWith(input.roleName) && /^[\p{Script=Han}]{2,4}$/u.test(valBeforeCarrier)) {
        return false;
      }
    }
    if (!isActor(input, source, cleanClause, previous)) return false;
    if (handCarryVerb.test(before) || arrival.test(before)) return false;
    // 禁止跨分句夹带与心理/谋划/掩盖谓语（如“微笑着盘算如何报复”“神情掩盖了恐惧”）；必须落在同一外显分句且有明确可见载体。
    if (value.length > 16 || /[，,；;。！？!?\n]/u.test(value) || privateMentalMood.test(value) || privateMentalMood.test(sentence)) return false;
    const hasCarrier = OBSERVABLE_MOOD_CARRIER.test(value) ||
      (OBSERVABLE_MOOD_CARRIER.test(before.slice(-6)) && observableMoodAdj.test(value) && value.length <= 12);
    if (!hasCarrier) return false;
    // 同源后文若在后续新句或明确转折/时间推进分句中出现同一主体新的外显神情，拒绝落盘过时的早期神情。
    if (tail) {
      const tailClauses = tail.split("\n");
      const sameSentencePrefixCount = sameSentenceAfter
        ? sameSentenceAfter.split(/[，,；;]/u).filter(s => s.trim()).length
        : 0;
      const transitionCue = /(?:^但|听完|之后|转而|却|但是|不过|才)/u;
      for (const [idx, laterClause] of tailClauses.entries()) {
        const trimmed = laterClause.trim();
        if (!trimmed || privateMentalMood.test(trimmed)) continue;
        const isLaterSentence = idx >= sameSentencePrefixCount;
        if (!isLaterSentence && !leadingConnectors.test(trimmed) && !transitionCue.test(trimmed)) continue;
        const cleanLater = stripLeadingConnectors(trimmed);
        if (OBSERVABLE_MOOD_CARRIER.test(cleanLater) && isActor(input, source, cleanLater, "")) return false;
      }
    }
    return true;
  }
  if (field === "position" || field === "action") {
    if (!isActor(input, source, sentence, previous)) return false;
    if (field === "position") return !/把|将|放下|搁下|手指|指尖/u.test(sentence) &&
      (seated.test(value) || arrival.test(before) || (hasSpatialReference(value) && /在|靠|坐|站|倚|躺|蹲|停|挨/u.test(quote)));
  }
  return true;
}

export function validEvidence(input: SceneExtractionInput, change: SceneChange, evidence: Evidence): boolean {
  const { field, quote, source, value } = change;
  const text = evidence.sources.get(source);
  if (!text || !quote.includes(value) || !/[\p{L}\p{N}]/u.test(value)) return false;
  if (field === "release") {
    const release = releaseInSource(input, source, text);
    if (!release || release.value !== value || !quote.includes(release.quote)) return false;
  }
  const index = text.indexOf(quote);
  if (index < 0 || text.indexOf(quote, index + 1) >= 0) return false;
  return validObservationAt(input, change, evidence, index);
}

// 模型引文须先唯一定位。宿主核对后文时已有原文坐标，台词中出现同一个词也不能改变旁白的位置。
function validObservationAt(input: SceneExtractionInput, change: SceneChange, evidence: Evidence, index: number,
  endingAfter?: number): boolean {
  const { field, quote, source, value } = change;
  const text = evidence.sources.get(source)!;
  const marker = quote.startsWith("*") && quote.endsWith("*") ? 1 : 0;
  const start = index + marker;
  const end = index + quote.length - marker;
  const part = evidence.parts.get(source)?.find(segment =>
    start >= segment.startOffset && end <= segment.endOffset);
  if (!part) return false;
  // 引文可带前因和追问。证据只取值所在的分句与引文的交集，不能借隔壁的动词或主语。
  const at = index + quote.indexOf(value);
  const until = at + value.length;
  if (at < start || until > end || quote.indexOf(value, quote.indexOf(value) + 1) >= 0) return false;
  if (field === "location" || field === "subLocation") {
    const place = evidence.places.find(p => p.source === source && p.valueStart === at && p.arrival);
    if (!place?.actors.length || place.actors.some(kind =>
      beforeRelocation({ ...place, valueEnd: until }, kind, evidence.places))) return false;
  }
  if ((field === "position" || field === "spatialRelations") && misplacedPosture(evidence, source, at, until)) return false;
  let sentenceStart = at;
  while (sentenceStart > 0 && !"。！？!?".includes(text[sentenceStart - 1]!)) sentenceStart--;
  const lead = text.slice(sentenceStart, at);
  const nextLine = lead.lastIndexOf("\n") + 1;
  const left = (source === "R1" && nextLine && !introducesExample(lead.slice(0, nextLine))
    ? lead.slice(nextLine) : lead).replace(/^[”」』’*\s]+/u, "");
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
  // 英语所有格与缩写里的撇号不结束引述。只规整用于判断的副本，匹配位置仍来自原文。
  const observation = contextBefore + clause;
  const assertion = field === "holding" ? observation.replace(/(?<=[a-z])’(?=[a-z])/giu, "'") : observation;
  // 看着别人做事时，只能把观察动作记给观察者。用原分句定位，即使模型只截取宾语里的动作也不能换主语。
  if (field === "action" && observerVerb.test(before)) return false;
  const gaze = field === "action" ? value.search(observerVerb) : -1;
  const actorClause = gaze < 0 ? clause : before + value.slice(0, gaze);
  if (question.test(clause) || negative.test(clause) ||
      indirectObservation(assertion, continuation) || privateOrPermission.test(direct) ||
      // 交出的是完整匹配的旧持物，只清本人手持，不对物品或去向中的同名外部业务词授予写权。
      (field !== "release" && requiresIndependentEvidence(direct)) || outcome.test(clause) || reversal.test(text.slice(start)) || otherAction.test(actorClause)) return false;
  if (negative.test(previous.replaceAll("不得不", "")) && !(source === "R1" && (field === "tone" || roleSubject(input, clause)))) return false;
  const rest = direct.slice(left.length + value.length + after.length);
  if (negative.test(rest) && (source !== "R1" || /其实|并非|根本|实际上/u.test(rest))) return false;
  if (endingAfter !== undefined) {
    // “我……，随即松手”可承接刚核实的主语。“她已经松手”可撤下持续标志，不据此补记历史动作。
    const between = text.slice(endingAfter, at).replace(/^[，,；;]\s*/u, "");
    return !stripLeadingConnectors(between) || isActor(input, source, clause, previous);
  }
  if (source === "R1" && (field === "action" || field === "note") && /已[经]?/u.test(clause)) return false;
  const proof = text.slice(Math.max(start, at - before.length), Math.min(end, until + after.length));
  const tail = field === "holding" || field === "location" || field === "subLocation" ||
      field === "attire" || field === "npcArrive" || field === "npcLeave" || field === "mood"
    ? followingEvents(evidence, source, until, field === "holding" || field === "attire" || field === "mood") : "";
  if (field === "holding") return heldBySource({
    roleName: source === "R1" ? input.roleName : undefined, value, quote: proof, sentence: clause,
    previous, earlier: text.slice(0, at - left.length), tail,
    implicitActor: isActor(input, source, clause, previous),
  });
  // “站在窗边看向门外”只有窗边是站位。检查指向时读到候选末尾，不能借后面的动作，也不能被它抹掉。
  const context = field === "position" || field === "spatialRelations" ? (before + value).trim() : clause;
  return observedValue({ ...change, quote: proof }, input, context, previous, tail, right.slice(after.length));
}

const laterActionEnding = /(?:松手|松开了?|放手|放开了?|抽出了?手|抽回了?手|收回了?手|收手|移开了?手|收起了?|合上了?|放下了?|停了下来|停下了?|转身离开)/gu;
const negatedEndingBefore = /(?:没有|没|未|并未|并没|不曾|不会|别|不要|不肯|不愿|舍不得|不)$/u;

// 同一个人也能一手做事、一手放开别的物件。明确写了对象时，用它核对原动作。
function endsAction(action: string, tail: string, at: number, verb: string) {
  if (verb.endsWith("手") || verb === "停了下来" || verb === "转身离开") return true;
  const front = /[把将]([^，,。！？!?；;\n*]{1,48})$/u.exec(tail.slice(Math.max(0, at - 49), at))?.[1];
  const after = tail.slice(at + verb.length).match(/^[\p{L}\p{N}]+/u)?.[0];
  const object = front ?? after;
  return !object || /^(?:了|手|双手|手指)$/u.test(object) || action.includes(object);
}

// 内联场记和辅助提取都不能把一次性动作带到下一轮。
const endedOrInstantAction = /(?:松开|松手|放开|放手|撒开|撒手|抽回|抽出|收回|收手|移开|挪开|放下|搁下|收起|合上|关上|停下|停止|结束|转身离开|走开|离开|点头|点了一下头|点了点头|摇头|摇了摇头|眨眼|眨了眨眼|笑了笑|微微一笑|叹气|叹了口气|挥手|挥了挥手)/u;

export function finalContactAction(input: SceneExtractionInput, change: SceneChange, evidence: Evidence): SceneChange {
  if (change.field !== "action") return change;
  const { source } = change;
  const text = evidence.sources.get(source)!;
  const end = text.indexOf(change.quote) + change.quote.indexOf(change.value) + change.value.length;
  const tailText = text.slice(end);
  if (/按|抵|握|牵|抓|拉住|扣住|搭在|扶住|搂住|抱住/u.test(change.value)) {
    const release = /(?:[把将](?:你的?|自己的?)?手(?:指|掌)?从[^，,。！？；;\n]{1,16}移开)|(?:从[你您]?的?(?:手腕|腕间|手背|掌心|胸前|怀中|手心)[上里处]?(?:自然|轻轻|缓缓|慢慢)?|手指|指尖|双手|手掌|手)?(?:[收抽]了?回[来去]?(?:背在身后)?|抽出了?手|松手|松开了?(?:你的?)?(?:手腕|手指|手)?|放手|放开了?(?:你的?)?(?:手腕|手指|手)?|移开了?(?:手指|手))/gu;
    let last = change;
    for (const match of tailText.matchAll(release)) {
      const value = match[0];
      const prefix = tailText.slice(Math.max(0, match.index - 6), match.index).trim();
      if (negatedEndingBefore.test(prefix)) continue;
      const until = end + match.index + value.length;
      const clause = text.slice(0, until).split(/[，,。！？；;\n]/u).at(-1)!;
      const explicitHand = /手|指|腕|臂|掌|胸前|怀中/u.test(clause);
      if (!explicitHand && (!/手|掌|腕|胸前/u.test(change.quote) || !/^(?:[，,。！？；;*\s]|$)/u.test(text.slice(until)))) continue;
      if (/^(?:了)?(?:视线|目光|话|衣|领|绳|门|杯)/u.test(text.slice(until))) continue;
      const candidate = { ...change, value, quote: value, ...(change.ongoing !== undefined ? { ongoing: false } : {}) };
      if (validEvidence(input, candidate, evidence)) last = candidate;
    }
    if (last !== change) return last;
  }
  if (endedOrInstantAction.test(change.value) && (change.ongoing ||
      input.scene.present.some(p => p.kind === (source === "R1" ? "role" : "protagonist") && p.actionOngoing))) {
    return { ...change, ongoing: false };
  }
  return change.ongoing && hasActionEnding(input, evidence, change.value, source, end)
    ? { ...change, ongoing: false } : change;
}

// 同批来句也有先后。核对旧动作时从本轮开头查起，角色的旁白不能替玩家结束行动。
export function hasActionEnding(input: SceneExtractionInput, evidence: Evidence, action: string, source?: string, end = 0) {
  let reached = source === undefined;
  for (const [id, line] of evidence.sources) {
    if (id === source) reached = true;
    if (!reached || (id === "R1" && source !== id)) continue;
    const offset = id === source ? end : 0;
    const tail = line.slice(offset);
    for (const match of tail.matchAll(laterActionEnding)) {
      const value = match[0];
      if (negatedEndingBefore.test(tail.slice(Math.max(0, match.index - 6), match.index).trim())) continue;
      if (!endsAction(action, tail, match.index, value)) continue;
      const ending = { field: "action", source: id, value, quote: value } as const;
      if (validObservationAt(input, ending, evidence, offset + match.index, id === source ? end : undefined)) {
        return true;
      }
    }
  }
  return false;
}

export function confirmedReleases(input: SceneExtractionInput, evidence: Evidence) {
  if (!input.preset.enabledBuiltinGroups.has("present_and_spatial")) return [];
  return input.scene.present.flatMap(person => {
    if (!person.holding || person.kind === "npc" ||
        input.scene.present.some(p => p !== person && p.kind === person.kind)) return [];
    for (const [source, text] of evidence.sources) {
      if ((source === "R1") !== (person.kind === "role")) continue;
      const change = releaseInSource(input, source, text);
      if (change && validEvidence(input, change, evidence)) return [{ person, change }];
    }
    return [];
  });
}
