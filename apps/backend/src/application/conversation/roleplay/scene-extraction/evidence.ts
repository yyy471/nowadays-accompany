import { requiresIndependentEvidence } from "../../../../domain/dialogue-facts.js";
import { segmentMessage } from "../../../../domain/message-segments.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";

// 引文匹配只说明某段文字存在。否定、条件、代人表态等须结合引文两侧核查。
const notObserved = /(?:不|没|未|并非|要是|若|假如|假设|假装|如果|除非|等到|的话|可能|也许|似乎|仿佛|好像|或许|听说|据说|说过|提起|提到|转述|写着|传闻|想象|回忆|记得|曾经|昨天|之前|上次|差点|险些|梦见|希望|将要|正要|打算|计划|准备|想|明天|待会|稍后|即将|还要|可否|请你|[?？吗呢吧]|(?:\b(?:if|maybe|not|never|almost|plan|want|will)\b))/iu;
const privateOrPermission = /同意|应允|答应|允许|接受|默认|承诺|好感|内心|心[想里中底情]|暗自|潜台词|喜欢|爱上/u;
const reversal = /撤回|改口|改成|更正|作废|取消|说错|反悔|算了|不算数/u;
const arrival = /(?:抵达|到达|[走踏步迈进][进入到]|[来回赶跑]到|到了|身处|位于|站在|坐在|停在|置身|(?:我|咱|她|他)们?(?:还|仍然?|已经|现在)?在)(?:了|着|这家|那家)?$/u;
const movedAgain = /走进|走入|进入|回到|抵达|来到|离开|走出/u;
const letGo = /[交递][给到]|[放搁][下回到在]|[立靠]在|丢下|松开|还给|交还/u;

/** 同一来源只切分一次，编号、原文和句段范围共用。 */
export function indexEvidence(input: SceneExtractionInput, sources: ReadonlyMap<string, string>) {
  const parts = new Map([...sources].map(([id, text]) => [id, segmentMessage(text, input.preset.dialogueMode, [], input.roleName)]));
  return { sources, parts };
}
type Evidence = ReturnType<typeof indexEvidence>;

function quotedUserText(text: string, offset: number): boolean {
  return /[“「『"‘]/u.test(text[offset - 1] ?? "");
}

/** 只比较后续实际叙述。台词、下一句的提议或追问都不能推翻已经交付的动作。 */
function followingEvents({ sources, parts }: Evidence, source: string, offset: number, sameActor: boolean): string {
  const events: string[] = [];
  let current = false;
  for (const [id, text] of sources) {
    if (source === id) current = true;
    if (!current || (sameActor && source !== "R1" && id === "R1")) continue;
    for (const segment of parts.get(id) ?? []) {
      if (segment.otherSpeaker || (segment.kind === "speech" &&
          (id === "R1" || quotedUserText(text, segment.startOffset)))) continue;
      const start = source === id ? Math.max(segment.startOffset, offset) : segment.startOffset;
      if (start >= segment.endOffset) continue;
      const tail = text.slice(start, segment.endOffset).split(/(?<=[。！？!?])/u);
      events.push(...tail.filter(v => !notObserved.test(v)));
    }
  }
  return events.join("\n");
}

function isActor(input: SceneExtractionInput, source: string, sentence: string): boolean {
  if (source !== "R1") return /^我(?!们)/u.test(sentence);
  if (/^(?:我|他|她)(?!们)/u.test(sentence) || sentence.startsWith(input.roleName)) return true;
  // 角色动作常直接以动词起句。点名配角或明确写对方的动作时不能将其归到角色本人。
  return !/^(?:你|您|用户|对方|大家|我们|他们|她们|两人)/u.test(sentence) &&
    !input.scene.present.some(p => p.kind !== "role" && sentence.startsWith(p.name)) &&
    !input.scene.characterProfiles.some(p => sentence.startsWith(p.name));
}

function observedValue({ field, quote, value, source, name }: SceneChange, input: SceneExtractionInput,
  sentence: string, tail: string) {
  if (notObserved.test(sentence) || /[“”「」『』"]|[你您](?:们)?(?:已|在|正|拿|到|坐|站)/u.test(sentence)) return false;
  if (sentence.slice(0, sentence.indexOf(quote) + quote.length).includes("说")) return false;
  const before = quote.slice(0, quote.indexOf(value));
  if (field === "location" || field === "subLocation") {
    if (source !== "R1" && !/^(?:我|咱|此刻|现在|走进|到达|抵达|来到)/u.test(sentence)) return false;
    return arrival.test(before) && !/^(?:旁的|附近的|门外的|方向|的照片)/u.test(tail) &&
      !/(?:等|要|让|请|希望|叫)(?:我|你|他|她|我们|他们)?(?:再)?(?:走进|到达|进入|抵达)/u.test(sentence) &&
      !movedAgain.test(tail);
  }
  if (field === "storyTime") return /晨|午|夜|晚|时|点|分|天|日|月|年|周|清早|黄昏|黎明|破晓|\d:\d/u.test(value);
  if (field === "weather") return /雨|雪|风|晴|阴|云|雷|雾|霜|冰雹|天色|阳光|天气/u.test(value);
  if (field === "tone") return /气氛|氛围|语气|口气|声调|声音|语速/u.test(quote);
  if (field === "appearance" || field === "clothing") {
    return !!name && quote.includes(name) && input.scene.characterProfiles.some(p => p.status === "present" && p.name === name);
  }
  if (field === "position" || field === "action" || field === "holding" || field === "release") {
    if (!isActor(input, source, sentence)) return false;
    if (field === "release") {
      const kind = source === "R1" ? "role" : "protagonist";
      const previous = input.scene.present.find(p => p.kind === kind)?.holding;
      // 只能清空本人确实持有、且本次交出的同一件物品。不根据别人伸手或愿望清空。
      return !!previous && !/[、，,和及]/u.test(previous) && letGo.test(quote) &&
        (value === previous || (value.length >= 2 && previous.endsWith(value)));
    }
    if (field === "holding") return !letGo.test(tail) &&
      /握|持|拿|捧|提着|抱|拎|攥|夹着|托着|手上|手中|手里|接过/u.test(quote);
    if (field === "position") return !/把|将|指向|指了指|望向/u.test(quote) &&
      (arrival.test(before) || /在|靠|坐|站|倚|躺|蹲|停|挨/u.test(quote));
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
  if (!part || part.otherSpeaker || (source !== "R1" && part.kind === "speech" && quotedUserText(text, part.startOffset))) return false;
  const before = text.slice(part.startOffset, start).match(/[^。！？!?\n]*$/u)?.[0] ?? "";
  const after = /[。！？!?]$/u.test(quote) ? "" : text.slice(end, part.endOffset).match(/^[^。！？!?\n]*[。！？!?]?/u)?.[0] ?? "";
  const sentence = (before + text.slice(start, end) + after).trim();
  if (privateOrPermission.test(sentence) || requiresIndependentEvidence(sentence) || reversal.test(text.slice(start))) return false;
  if (source === "R1" && part.kind !== "narration") return false;
  const tail = field === "holding" || field === "location" || field === "subLocation"
    ? followingEvents(evidence, source, index + quote.indexOf(value) + value.length, field === "holding") : "";
  return observedValue({ ...change, quote: text.slice(start, end) }, input, sentence, tail);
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
