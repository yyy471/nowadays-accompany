import { classifyDialogueFact, describesExternalOperation, isPreliminaryAction, sharesDetail } from "./dialogue-fact-classifier.js";
import { segmentMessage } from "./message-segments.js";

export interface OutcomeSource {
  kind: "message" | "tool_result";
  status: string;
  speaker: "user" | "assistant" | null;
  content: string;
  deliveredAttachment: number;
}

// 只拦明确的完成断言。对话、印象、失败和计划照常保存，不尝试从散文推演整条事件链。
const completion = /(?:已(?:经)?(?:完成|办妥|做完|履行|兑现)|完成了|已办好|已做完|成功(?:了|地)?(?:发送|交付)|\b(?:completed|fulfilled|finished)\b)/iu;
const delivered = /(?:已(?:经)?|成功|完毕|送达|发[出给送].{0,12}了|发了|发送完|\b(?:sent|paid|successfully)\b)/iu;
const unresolved = /[？?]|尚未|并未|还没|没有|未能|没能|未完成|未成功|失败|未确认|不确定|是否|待核实|无法确认|\b(?:not|failed|unsure|never)\b/iu;
const player = /用户|玩家|\b(?:player|user)\b/iu;

export function assertedCompletions(text: string, topic = "") {
  return text.split(/(?<=[。！？!?；;\n])/u).filter(clause => {
    if (!clause || unresolved.test(clause) || isPreliminaryAction(clause)) return false;
    return completion.test(clause) || (delivered.test(clause) && describesExternalOperation(topic + " " + clause));
  });
}

// 回执需要对应所称的结果。附件能证明本消息交付了文件，不能证明已另发邮件。
function deliveryTarget(text: string) {
  if (/邮件|电邮|\be-?mail\b/iu.test(text)) return "mail";
  if (/短信|\bsms\b/iu.test(text)) return "sms";
  if (/文件|附件|\b(?:file|attachment)\b/iu.test(text)) return "file";
  if (/支付|付款|转账|\b(?:paid|payment|transfer)\b/iu.test(text)) return "payment";
}

/** 只检查当前断言引用的原件。允许用户亲历和角色当场演出的动作，口头转述不能替另一方履约。 */
export function supportsCompletion(clause: string, topic: string, source: OutcomeSource): boolean {
  const text = clause + " " + topic;
  const external = describesExternalOperation(text);
  const target = deliveryTarget(text);
  if (source.kind === "tool_result") {
    if (source.status !== "success" || (target && deliveryTarget(source.content) !== target)) return false;
    // 成功读到同名文件不能证明已发送。失败回执仍可支持「尝试失败」。
    return !external || (describesExternalOperation(source.content) && !unresolved.test(source.content));
  }
  // 常见的「点头 + 自述」只有点头属于演出，必须核对操作本身。
  const detail = clause.replace(completion, " ") + " " + topic;
  if (source.speaker === "user") {
    if (unresolved.test(source.content)) return false;
    const supports = (line: string, subject: string) =>
      (target ? deliveryTarget(line) === target : sharesDetail(line, subject)) &&
      /(?:完成|办妥|做完|已(?:经)?|刚才|刚刚|亲眼|收到|当面|亲手|\b(?:finished|completed|received)\b)/iu.test(line);
    if (!isPreliminaryAction(source.content)) return supports(source.content, detail);
    // 一句许可不否定另一句独立的亲历结果。不能拆开转述、条件或同句计划，也不能借用另一件事的标题。
    const statement = (quote: string) => classifyDialogueFact({ quote, speaker: "user", channel: "scene", form: "input" }, false).statement;
    if (["report", "relayed", "hearsay", "hypothesis", "limit"].includes(statement(source.content))) return false;
    return source.content.split(/(?<=[。！!])\s*/u).some(line =>
      /^(?:我(?!们)|I\b)/iu.test(line) && completion.test(line) && statement(line) === "statement" && !isPreliminaryAction(line) &&
      supports(line, clause.replace(completion, " ")));
  }
  if (source.speaker !== "assistant" || player.test(clause)) return false;
  if (external) return target === "file" && source.deliveredAttachment === 1;
  const mode = /[“「『"]/u.test(source.content) ? "story" : "chat";
  return segmentMessage(source.content, mode).some(part =>
    part.kind === "narration" && !part.otherSpeaker && !isPreliminaryAction(part.text) && !unresolved.test(part.text) &&
    sharesDetail(part.text, detail));
}
