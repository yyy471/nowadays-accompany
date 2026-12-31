import { MemoryOperationInvalidError } from "../../domain/errors.js";
import { directPlayerClauses } from "../../domain/direct-player-clauses.js";
import { classifyDialogueFact } from "../../domain/dialogue-fact-classifier.js";
import type { EvidenceSender, MemoryClaim } from "../../domain/memory.js";
import { containsReportedSpeech, segmentMessage } from "../../domain/message-segments.js";
import { peerPerspective } from "../../domain/peer-impression.js";
import type { NextSegment } from "../../storage/memory/memory-store.js";
import type { PeerSource } from "../../storage/memory/peer-memory-store.js";

interface MessageSource {
  sender: EvidenceSender;
  channel?: "scene" | "phone";
  publishedReply?: boolean;
  body?: string;
}

interface Quote {
  text: string;
  from: number;
  to: number;
  context: string;
}

type GroundedClaim = MemoryClaim & { quoteContext?: string };

// 承诺要有本人明确承担的台词。普通陈述、观望和单独一声应答仍只保留原话。
const ownsPromise = /(?:^|[\s，,。！!；;：:“「『"])(?:我(?:只|仅|一定|向你)?(?:答应|保证|承诺|许诺|负责|应下|包办)(?!过|的|书)|交给我(?:吧|了)?(?=[。！!，,」”\s]|$)|我来负责|i (?:promise|undertake|agree) to\b)/iu;

// 原话属实也可能是在否认、追问或复述另一方的承诺。保留原话，避免检索时打上「角色承诺」标签。
const notOwnPromise = /[?？]|我不是说|假设|假如|(?:如果|要是|的话)(?![^。！？]*(?:我答应|我保证|我承诺|我负责))|(?:没(?:有)?|未(?:曾)?|不(?:会|能|肯|愿)?|拒绝|别)(?:向.{1,8})?(?:答应|同意|承诺|许诺|保证|负责|应下)|(?:你们?|他|她|对方|大家)(?:当时|早就|也|已经|曾经)?(?:说要|答应|同意|承诺|负责|来做)|(?:我想|我打算|我准备|也许|说不定|不确定|还得看|再说吧)/u;

/** 分段边界按码点保存，正文定位与句段偏移按 JS 字符串下标计算。引用卡片和附件说明不属于消息正文。 */
function locateQuote(body: string, ranges: readonly { fromChar: number; toChar: number }[], text: string): Quote | undefined {
  const chars = Array.from(body);
  for (const { fromChar, toChar } of ranges) {
    const index = chars.slice(fromChar, toChar).join("").indexOf(text);
    if (index < 0) continue;
    const from = chars.slice(0, fromChar).join("").length + index;
    const to = from + text.length;
    // 短引文可能把“还没”“除非”等条件截掉。只补回原消息中同一句的上下文。
    const before = body.slice(Math.max(0, from - 240), from).match(/[^。！？!?\n]*$/u)?.[0] ?? "";
    const after = /[。！？!?\n]$/u.test(text) ? "" :
      body.slice(to, to + 240).match(/^[^。！？!?\n]*[。！？!?]?/u)?.[0] ?? "";
    return { text, from, to, context: before + text + after };
  }
  return;
}

function spokenPromise(body: string, quote: Quote, roleName: string) {
  if (!ownsPromise.test(quote.text) || containsReportedSpeech(quote.context) || notOwnPromise.test(quote.context)) return false;
  // 逐句检查重叠范围，允许带引号或跨句的承诺，排除旁白、署名的其他说话人与引述。
  const pieces = segmentMessage(body, "chat", [], roleName)
    .filter(piece => piece.endOffset > quote.from && piece.startOffset < quote.to);
  return pieces.length > 0 && pieces.every(piece => piece.kind === "speech" && !piece.otherSpeaker);
}

/** 释怀是本人后来的一次表态。另一方的话、澄清事实或工具成功都不足以替本人放下。 */
export function groundRelease(claim: MemoryClaim, source: MessageSource, items: readonly NextSegment[],
    roleName: string, peer?: PeerSource): GroundedClaim | undefined {
  const body = peer?.text ?? source.body;
  if (!body || (peer ? peer.actorId !== peer.roleId : source.sender !== "assistant" || !source.publishedReply)) return;
  const channel = peer ? (peer.scope.kind === "room" ? peer.scope.channel : "phone") : source.channel;
  if (!peerPerspective(body,channel).released || !peerPerspective(claim.text,channel).released) return;
  // 群聊抬头、互聊封装不属于发言。只在完整见过本人正文时核验，绝不拿同名的片段代替它。
  if (peer && !items.some(item => item.segment.fromChar === 0 && item.segment.toChar === Array.from(item.content).length &&
    (peer.scope.kind === "exchange" ? item.content.includes(JSON.stringify(body)) : item.content.endsWith(body)))) return;
  const ranges = peer ? [{ fromChar: 0, toChar: Array.from(body).length }] : items.map(item => item.segment);
  const quote = locateQuote(body, ranges, claim.text);
  if (!quote || !peerPerspective(quote.context.replace(/^[“「『"]|[”」』"]$/gu, ""),channel).released) return;
  const pieces = segmentMessage(body, "chat", [], roleName)
    .filter(piece => piece.endOffset > quote.from && piece.startOffset < quote.to);
  if (pieces.length && pieces.every(piece => piece.kind === "speech" && !piece.otherSpeaker)) {
    return { ...claim, quoteContext: quote.context };
  }
}

/** 明确写成玩家承诺的描述须能还原为玩家的一句原话。不能从疑问、转述或附带条件中截取一句应允。 */
export function supportsPlayerPromise(body: string, description: string, ranges: readonly { fromChar: number; toChar: number }[],
  channel: "scene" | "phone") {
  const text = description.replace(/^(?:用户|玩家)/u, "我").replace(/[。！!]$/u, "");
  const quote = locateQuote(body, ranges, text);
  if (!quote || notOwnPromise.test(quote.context)) return false;
  // 逗号后的范围和条件也属于应允，不能只匹配前半句。剥掉演出分隔符后保留整句核对。
  const speech = channel === "phone" ? body : directPlayerClauses(body).speech;
  if (!speech.split(/[。；;！!\n]+/u).some(line => line.replace(/^[，,\s]+|[，,\s]+$/gu, "") === text)) return false;
  const fact = classifyDialogueFact({ quote: text, speaker: "user", form: "input", channel }, false);
  return fact.commitment === "accepted" || fact.commitment === "limited" ||
    (fact.statement === "statement" || fact.statement === "intention") && ownsPromise.test(text);
}

/** 群聊和互聊的见证权不代表本人发言。先核对已提交片段，再到去掉抬头和封装的实际台词中核对承诺。 */
export function groundPeerCommitment(claim: MemoryClaim, source: PeerSource | undefined,
  items: readonly NextSegment[], roleName: string): GroundedClaim | undefined {
  if (!source || source.actorId !== source.roleId) return;
  const submitted = source.scope.kind === "exchange" ? JSON.stringify(claim.text).slice(1, -1) : claim.text;
  if (!items.some(({ content, segment }) =>
    Array.from(content).slice(segment.fromChar, segment.toChar).join("").includes(submitted))) return;
  const quote = locateQuote(source.text, [{ fromChar: 0, toChar: Array.from(source.text).length }], claim.text);
  if (quote && spokenPromise(source.text, quote, roleName)) return { ...claim, quoteContext: quote.context };
}

/** 直聊只把本人已发表的承诺归给本人。保留用户实际答复，角色的复述不能充当用户行动的独立证明。 */
export function groundMessageClaim(
  claim: MemoryClaim, source: MessageSource, ranges: readonly { fromChar: number; toChar: number }[],
  roleName: string,
): GroundedClaim {
  const { body, sender, publishedReply } = source;
  if (body === undefined || !sender) throw new MemoryOperationInvalidError("无法核对消息来源", { evidenceId: claim.evidenceId });
  const explicitQuote = claim.kind === "user_quote" || claim.kind === "shared_detail";
  const ownReport = claim.kind === "observation" && sender === "assistant";
  if (!(explicitQuote || ownReport || claim.kind === "commitment")) return claim;
  const quote = locateQuote(body, ranges, claim.text);
  if (explicitQuote) {
    if (!quote || (claim.kind === "user_quote" ? sender !== "user" : !publishedReply)) {
      throw new MemoryOperationInvalidError("说法必须与当前片段的发言者和原话匹配", { kind: claim.kind, evidenceId: claim.evidenceId });
    }
    return { ...claim, quoteContext: quote.context };
  }
  if (quote && claim.kind === "commitment" && sender === "assistant" && publishedReply && spokenPromise(body, quote, roleName)) {
    return { ...claim, quoteContext: quote.context };
  }
  // 只在整条短消息都交给整理器看过时，才用真实原话代替它写出的无依据转述。独处记录不能冒充已讲台词。
  if (sender === "user" || publishedReply) {
    const original = quote ?? (body.trim() && body.length <= 240 ? locateQuote(body, ranges, body) : undefined);
    if (original) return {
      ...claim, kind: sender === "user" ? "user_quote" : "shared_detail",
      text: original.text, quoteContext: original.context,
    };
  }
  return { ...claim, kind: "impression" };
}
