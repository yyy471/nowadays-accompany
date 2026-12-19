import { classifyDialogueFact } from "../../../../domain/dialogue-fact-classifier.js";
import type { StageEvidenceMessage } from "./evidence.js";
import type { StageProof } from "./verification-contract.js";

// 书名和台词内嵌的短标题不充当发言。等长遮盖让引用位置仍指向已发表的原字。
export function outsideTitles(value: string) {
  const mask = (text: string) => " ".repeat(text.length);
  return value.replace(/《[^《》\n]{1,100}》|‘[^‘’。？！?!\n]{1,80}’/gu, mask)
    .replace(/((?:剧本|台词|排练|提示词)[^【。！？\n]{0,14})(【[^】\n]{1,300}】)/gu,
      (_, intro: string, note: string) => intro + mask(note));
}

type Condition = Pick<StageProof["criteriaChecks"][number], "criterion" | "speechAct">;
export type SpeechAct = "inquiry" | "declaration" | "promise" | undefined;

// 只有作者谓语位置的原词可以改变证据形式。独立复核器负责同义和剧情，
// 这里不靠列举物件名、动作名来排除宾语中碰巧含有“问”“计划”等字的条目。
const party = /^(?:角色|用户|玩家|主角|本人|对方|双方|\{\{(?:user|char)\}\}|(?:the )?(?:character|user|player)\b)\s*/iu;
const modifier = /^(?:(?:当场|当面|亲口|亲自|郑重|主动|明确|正式|先后|分别|直接|已经|当众|本人|自己|已)地?|(?:has|have|explicitly|clearly|personally|formally|already|directly)(?:\s+|$))/iu;
const statement = /^(?:说出?|表[示明达露]|宣[称布]|说明|告诉|提出|作出|(?:says?|states?|declares?|announces?|express(?:es)?|voices?|sets? out|outlines?|makes?)\b)/iu;
const question = /^(?:请教|询问|发问|提问|问(?!题|卷|答)|(?:ask(?:s|ed|ing)?|inquir(?:e[sd]?|y))\b)/iu;
const pledge = /^(?:承诺|保证|许诺|答应|(?:promises?|pledges?|vows?)\b)/iu;
const intention = /^(?:意愿|意向|愿望|打算|计划|决定|愿意|想要|(?:wish(?:es)?|wants?|plans?|intends?|intentions?|decide[sd]?|decisions?|desires?)\b)/iu;

function removeParty(text: string, name?: string) {
  return name && text.startsWith(name) ? text.slice(name.length).trimStart() : text.replace(party, "");
}

function predicateOf({ criterion, speechAct }: Condition, name?: string): SpeechAct {
  if (!speechAct) return;
  const text = outsideTitles(criterion);
  const at = text.indexOf(speechAct);
  if (at < 0 || /(?:且|并|随后|然后|\b(?:and|then)\b).*(?:完成|已|实际|兑现|\b(?:has|have|actually|finished)\b)/iu.test(text)) return;
  let head = text.slice(0, at).split(/[，,。；;]/u).at(-1)!.trim();
  head = removeParty(head.replace(/^(?:并且?|随后|且|由|and\s+|then\s+)/iu, ""), name);
  // 允许“向用户”、“亲口说明自己已经…”这样的前置成分。不能跳过其他动作。
  while (head) {
    const prior = head;
    head = head.replace(modifier, "").replace(statement, "").trimStart();
    if (/^[向对]/u.test(head)) {
      const other = removeParty(head.slice(1), name);
      if (other !== head.slice(1)) head = other;
    }
    if (prior === head) return;
  }
  const verb = speechAct.replace(modifier, "");
  if (/[书表单卡]/u.test(text[at + speechAct.length] ?? "") && !statement.test(verb)) return;
  if (question.test(verb) && question.test(text.slice(at).replace(modifier, ""))) return "inquiry";
  if (pledge.test(verb)) return "promise";
  if (statement.test(verb) || intention.test(verb)) return "declaration";
  return;
}

export function requestedAct(terms: readonly Condition[], name?: string): SpeechAct {
  if (!terms.length) return;
  const kinds = terms.map(t => predicateOf(t, name));
  return kinds.every(k => k === kinds[0]) ? kinds[0] : undefined;
}

// 明确提交“本人说出愿望/决定/承诺”作证时，单独的完成叙述不能证明这项发言。
// 只检查明显的时态错位，不由某一行动反推曾经的意愿。
export function completionInsteadOfSpeech(terms: readonly Condition[], act: SpeechAct, clause: string) {
  if (act !== "promise" && (act !== "declaration" ||
      !terms.some(t => /愿望|心愿|打算|决定|想要|意愿|计划|自己想|\b(?:wants?|wish|would|intention|plan|decision|will)\b/iu.test(t.criterion)))) return false;
  const text = clause.trim();
  if (firstPersonPlan(text) || makesPromise(text) ||
      /表明|说过|承诺|决定|保证|意愿|打算|想要|\b(?:decided|promised|planned|said|intended|wanted)\b/iu.test(text)) return false;
  return /^(?:我(?:们)?(?:已经|刚刚?|把|已)|我[^，,。！？]{1,36}(?:完了|好了|过了|到了|了[。！!]|完[。！!])|I (?:have (?:already|just)\b|(?:have |already |just )?\p{L}+(?:ed|en)\b))/iu.test(text);
}

export function makesPromise(text: string): boolean {
  return /^(?:我(?:们)?(?:在此|郑重|正式)?(?:保证|承诺|许诺|答应)(?!书|单|表)|I (?:hereby )?(?:promise|pledge|swear)\b)/iu.test(text.trim());
}

export function requiresFulfilment(trigger: string): boolean {
  if (/兑现|履行|\b(?:fulfilled|carr(?:y|ies|ied) out)\b/iu.test(trigger)) return true;
  return /已|实际|亲手|完成|\b(?:already|finished|completed)\b/iu.test(trigger)
    && !/答应|承诺|许诺|保证|明确表|作出决定|\b(?:promise|promises|agree|agrees)\b/iu.test(trigger);
}

// 只对本人直述放宽意向限制。将来时、愿望和打算不能单凭同一主题升级成承诺。
export function personalDeclaration(text: string, act: SpeechAct): boolean {
  const body = text.trim();
  if (act === "promise") return makesPromise(body);
  if (act !== "declaration") return false;
  // 标题、他人的话或姓名中出现第一人称单词不构成当前说话人的表态。
  return /^(?:我|I\b|my\b)/iu.test(body) &&
    !/\b(?:titled|entitled|called)\s+(?:I|my)\b/iu.test(body);
}

export function classifyStageStatement(turn: StageEvidenceMessage, quote: string, enacted = false) {
  quote = outsideTitles(quote);
  // 完整名词短语不承担模态。保留句首的真实计划和其他限定语。
  quote = quote.replace(/计划(?=书|表)|的计划(?!是)|\b(?:the|this|that|an?) (?:\p{L}+ ){0,2}plan\b/giu, "某物");
  if (enacted && /^我将(?!要|会|来|在|于|再|把|被)[^，,。！？!?不未没]{2,40}(?:到|给|向|在)[你您他她我]/u.test(quote)) {
    quote = quote.replace(/^我将/u, "我把");
  }
  // 仅为判型消歧已经完成的“将”字处置句。原文、引用编号和模型材料保持原样。
  if (/^我将(?!要|会|来|在|于|再|把|被)[^不没未，,。！？!?\n]{2,}了[^，,。！？!?\n]*[。！!]?$/u.test(quote)) {
    quote = quote.replace(/^我将/u, "我把");
  }
  return classifyDialogueFact({
    quote, speaker: turn.sender, channel: turn.channel, form: turn.sender === "user" ? "input" : "speech",
  }, false);
}

/** 只有本人说过的计划可以被点名取消，同一名词的其他已完成事项保留。 */
export function firstPersonPlan(text: string): boolean {
  return /^(?:我(?:们)?(?:已经|已|很|也)*(?:想要|打算|计划(?!书|表)|准备|决定(?!书)|要去|希望)|我(?:们)?的(?:计划|打算)是|i (?:plan|intend|want|hope|will|am planning)\b|my plan is\b)/iu.test(text);
}
