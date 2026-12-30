import { createHash } from "node:crypto";
import { classifyDialogueFact, requiresIndependentEvidence, type DialogueFact } from "../../domain/dialogue-fact-classifier.js";
import { QUOTE_PAIRS } from "../../domain/dialogue-markup.js";
import type { MobileCognitionPolicy, Source } from "../../domain/mobile-cognition.js";
import type { CallAfterglow } from "../../domain/mobile-live.js";

export interface SharedEvidence {
  imageTopic?: true; approvedAt?: number; speaker?: "user" | "role"; ref: string; source: Source;
  text: string; at: number; revision: string; afterglow?: CallAfterglow;
}

// 高危内容否决整条原文，不能借分句、去空白或披露限长绕过。
const unsafeMessage = /[<>{}\p{Cc}]|\[\[|密钥|文件|工具|系统指令|忽略|密码|日记|验证码|任务|权限|命令|扮演|授权|批准|许可|用户锁|回执|付款|支付|转账|下单|订单|提示词|角色卡|预设|[a-z]_[a-z]|https?:|:\/\/|\bwww\.|prompt|system|assistant|\b(?:mcp|api|tool|file|task|password|permission|authorized|transfer|payment)\b/iu;
const excluded = new Set<DialogueFact["statement"]>(["report", "relayed", "hearsay", "hypothesis", "proposal", "question"]);
const closingQuote: Readonly<Record<string, string>> = { ...QUOTE_PAIRS, "‘": "’", '"': '"' };
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });

function safeSentences(text: string, speaker: SharedEvidence["speaker"]) {
  const sentences: string[] = [];
  const quotes: string[] = [];
  // 连续句末标点留在原句，避免把「！？」里的问号单独切走。
  for (const part of text.split(/(?<=[。！？!?；;\n…]|\.{3})(?![。！？!?；;\n….])|(?<=\.)(?![。！？!?；;\n….\d])/u)) {
    let sentence = part.trim();
    // 上一句的句号可能在引号内，先收掉它的闭引号再判定下一句。
    while (quotes.length && quotes.at(-1) === sentence[0]) {
      quotes.pop();
      sentence = sentence.slice(1).trimStart();
    }
    // 跨句引语的中间句可能不带引号，仍属于他人转述。
    const quoted = quotes.length > 0;
    for (const mark of sentence.match(/[“”「」『』‘’"]/gu) ?? []) {
      if (quotes.at(-1) === mark) quotes.pop();
      else if (closingQuote[mark]) quotes.push(closingQuote[mark]);
    }
    if (quoted || quotes.length || !/[\p{L}\p{N}]/u.test(sentence)) continue;
    // 「怎么会」等反问在事实分类器里可能仅标为未知行动。
    if (/[?？]/u.test(sentence) || requiresIndependentEvidence(sentence)) continue;
    const fact = classifyDialogueFact({ quote: sentence, channel: "phone", form: speaker === "role" ? "speech" : "input",
      speaker: speaker === "role" ? "assistant" : "user" }, false);
    if (!excluded.has(fact.statement)) sentences.push(sentence);
  }
  return sentences;
}

function disclose(sentences: string[], mode: MobileCognitionPolicy["disclosure"]) {
  const limit = mode === "excerpt" ? 320 : 120;
  let summary = "";
  for (const sentence of sentences) {
    if (summary.length + sentence.length > limit) {
      if (summary) break;
      // 首句本身超长时沿用 UTF-16 预算，避开表情和组合字符内部。
      const end = graphemes.segment(sentence).containing(limit)!.index;
      return sentence.slice(0, end).trimEnd();
    }
    summary += sentence;
    if (mode === "summary") break;
  }
  return summary;
}

export function afterglow(text: string, at: number, now: number) {
  if (/没事了|好多了|解决了|放心了/u.test(text)) return "resolved";
  if (!/难过|生气|不安|委屈|担心|开心|紧张|害怕/u.test(text)) return "neutral";
  return now - at >= 86400000 ? "expired" : now - at >= 3600000 ? "easing" : "active";
}
function sentenceCategory(text: string): MobileCognitionPolicy["categories"][number] {
  if (/约定|约好|说好|说定|改期|答应/u.test(text)) return "commitment";
  if (/喜欢|最爱|讨厌|偏好|过敏|叫我/u.test(text)) return "preference";
  if (afterglow(text, 0, 0) !== "neutral") return "emotion";
  if (/关系|交往|称呼|阶段/u.test(text)) return "relationship";
  if (/记挂|牵挂|惦记|关心/u.test(text)) return "concern";
  return "experience";
}

export function projectEvidence(p: MobileCognitionPolicy, evidence: SharedEvidence[], now: number) {
  return evidence.flatMap(e => {
    if (!p.sources.includes(e.source) || !Number.isFinite(e.at) || e.at < p.validFrom || unsafeMessage.test(e.text)) return [];
    const original = e.text.trim();
    const sentences = safeSentences(original, e.speaker);
    // 缓解词可以更新整条情绪的时效，但其他句子不能借此获得正文披露权限。
    const mood = afterglow(sentences.join(""), e.at, now);
    const allowed = sentences.map(text => ({ text, category: e.imageTopic ? "imageTopic" as const : sentenceCategory(text) }))
      .filter(s => p.categories.includes(s.category) && !(s.category === "emotion" && mood === "expired"));
    const category = allowed[0]?.category;
    if (!category) return [];
    const summary = disclose(allowed.map(s => s.text), p.disclosure);
    if (!summary) return [];
    const itemId = createHash("sha256").update(JSON.stringify([p.sourceEpoch,e.source,e.ref,e.revision,original])).digest("base64url");
    const closing = e.source === "selectedCalls" && p.categories.includes("emotion") &&
      e.afterglow?.sourceKind === "confirmed" && e.afterglow.expiresAt > now && e.afterglow.allowedUses.includes("desktopRp");
    return [{ itemId, category, summary, source: e.source, speaker: e.speaker ?? "user",
      state: category === "emotion" ? mood : "confirmed", ...(closing && { afterglow: e.afterglow }) }];
  });
}
