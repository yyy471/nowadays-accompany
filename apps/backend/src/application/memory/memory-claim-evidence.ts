import { MemoryOperationInvalidError } from "../../domain/errors.js";
import type { EvidenceSender, MemoryClaim } from "../../domain/memory.js";
import { containsReportedSpeech, segmentMessage } from "../../domain/message-segments.js";

interface MessageSource {
  sender: EvidenceSender;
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
  if (quote && claim.kind === "commitment" && publishedReply &&
      !containsReportedSpeech(quote.context) && !notOwnPromise.test(quote.context)) {
    // 逐句检查重叠范围，允许带引号或跨句的承诺，排除旁白、署名的其他说话人与引述。
    const pieces = segmentMessage(body, "chat", [], roleName)
      .filter(piece => piece.endOffset > quote.from && piece.startOffset < quote.to);
    if (pieces.length && pieces.every(piece => piece.kind === "speech" && !piece.otherSpeaker)) {
      return { ...claim, quoteContext: quote.context };
    }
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
