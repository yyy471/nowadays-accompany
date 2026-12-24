import { readNumber } from "./novel.js";

// 限于可直接对照的计量单位。避开日期、相对时长、数量词和世界时间推算。
const quantity = /(?<![\d.])(\d{1,12}(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]{1,12})\s*(块钱|块|[美日欧港澳加新银金]?元|英镑|法郎|千米|公里|厘米|毫米|公斤|千克|毫克|毫升|摄氏度|%)(?!素|旦|年|件|音|气|神)/gu;
const units: Record<string, string> = { 块钱: "元", 块: "元", 千米: "公里", 千克: "公斤" };
// “块”也可能是实物的量词，只在明确的单价格式下认作金额。单价不为实付总额或不同周期作证。
const period = "(分钟|小时|天|日|晚|周|月|年|次|趟|公里|千米|公斤|斤)";
const rateAfter = new RegExp(String.raw`^[ \t]*(?:每|一|\/)[ \t]*${period}(?=$|[\s,、。!?;)”」])`, "u");
const rateBefore = new RegExp(String.raw`(?:每|一)${period}[ \t]*$`, "u");
const currency = /(?:元|英镑|法郎)(?:\/\S+)?$/u;
function quantities(text: string) {
  const values = new Set<string>();
  const raw = text.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "");
  for (const match of raw.matchAll(quantity)) {
    const [, amount, unit] = match;
    const normalized = units[unit!] ?? unit!;
    const tail = raw.slice(match.index + match[0].length);
    const suffix = currency.test(normalized) ? rateAfter.exec(tail)?.[1] : undefined;
    const per = suffix ?? (currency.test(normalized)
      ? rateBefore.exec(raw.slice(Math.max(0, match.index - 16), match.index))?.[1] : undefined);
    if (unit === "块" && (!per || (!suffix && !/^(?:$|[\s,、。!?;)”」])/u.test(tail)))) continue;
    const n = amount!.includes(".") ? Number(amount) : readNumber(amount!);
    if (Number.isFinite(n) && n > 0) values.add(n + normalized + (per ? "/" + (units[per] ?? per) : ""));
  }
  return values;
}

// 只核对能明确分辨方向的收支。先按原话、再按分句取证，不能把甲的姓名、乙的动作与另一次的金额拼在一起。
const payment = /退还|退回|退给|退款|退了|收下|收到|收取|收了|收款|付款|付给|付清|付了|支付|垫付|转账|转给|交给|交了|(?<=[没未已])(?:付|收|退|交)/u;
const uncertain = /[？?]|假如|如果|打算|准备|考虑|计划|要不要|可能|尚未|不曾|未曾|并未|没有|[没未][付交收退转支]|拒绝|据说|误传|否认|以为|不确定|别替|不要/u;
function payments(text: string) {
  const rows: { value: string; flow: string; actor: string | undefined; recipient: string | undefined; tentative: boolean }[] = [];
  for (let line of text.split("\n")) {
    const speaker = line.match(/^(?:#\d+ \[发送时间 [^\]]+\] )?\[([^\]·]{1,16})(?:·[^\]]+)?\]:\s*/u);
    if (speaker) line = line.slice(speaker[0].length);
    for (const sentence of line.split(/(?<=[。！？!?；;])/u)) {
      if (!payment.test(sentence)) continue;
      const parts = sentence.split(/，|(?<!\d),|,(?!\d)/u);
      // 金额前置时可与同一句里唯一的动作配对。多笔收支必须各在自己的分句内。
      for (const clause of parts.filter(s => payment.test(s)).length === 1 ? [sentence] : parts) {
        const op = payment.exec(clause);
        if (!op) continue;
        const flow = op[0].includes("退") ? "refund" : op[0].includes("收") ? "receive" : "pay";
        const prefix = clause.slice(0, op.index).replace(/(?:已经|已|刚刚|亲手|当面|实际|刚|又|也)+$/u, "");
        const subject = prefix.match(/(?:^|[，,：“「])([\p{Script=Han}]{1,4})$/u)?.[1];
        const actor = subject === "我" ? speaker?.[1] :
          subject && !/(?:钱|费用|金|款|费|元|他|她|这|那|自己|昨天|今天|刚才|后来|另)$/u.test(subject) ? subject : undefined;
        // “交给某人的费用是……”中的长修饰语并不是收款人姓名。
        const name = clause.slice(op.index).match(/^(?:支付给|付给|交给|退给|转给)([\p{Script=Han}]{1,4}?)(?=[，。；！\d零一二两三四五六七八九十百]|$)/u)?.[1];
        const recipient = name?.includes("的") ? undefined : name;
        for (const value of quantities(clause)) {
          if (currency.test(value)) rows.push({ value, flow, actor, recipient, tentative: uncertain.test(clause) });
        }
      }
    }
  }
  return rows;
}

function contradictsPayments(text: string, original: string) {
  const claims = payments(text).filter(r => !r.tentative);
  if (!claims.length) return false;
  const entries = payments(original);
  return claims.some(c => {
    const same = entries.filter(r => r.value === c.value);
    if (!same.length) return false;
    return !same.some(r => {
      if (r.tentative) return false;
      // 只否决明确相反的方向和当事人。第一人称叙述、代词和全名未必可直接比较。
      if (c.flow === "receive" && r.flow !== "receive") return !different(c.actor, r.recipient);
      if (r.flow === "receive" && c.flow === "pay") return !different(r.actor, c.recipient);
      if (c.flow !== r.flow || different(r.actor, c.actor)) return false;
      return !r.actor || !c.actor || !different(r.recipient, c.recipient);
    });
  });
}

function different(a?: string, b?: string) {
  // 带修饰语的职称、称谓和人称代词不能用字面差异断定换了人。
  if (!a || !b || /[我你他她]$/u.test(a) || /[我你他她]$/u.test(b)) return false;
  return !a.endsWith(b) && !b.endsWith(a) && a.slice(-2) !== b.slice(-2);
}

function onlyDenied(source: string, action: string) {
  let denied = false;
  for (let i = source.indexOf(action); i >= 0; i = source.indexOf(action, i + action.length)) {
    const prefix = source.slice(Math.max(0, i - 3), i);
    if (/(?:没人|无人|未曾|没有|没|未)$/u.test(prefix)) denied = true;
    else if (!/(?:别|不要|禁止)$/u.test(prefix)) return false;
  }
  // 单独一句“别做”并不能证明没有发生。
  return denied;
}

/** 只拦明确冲突。缺乏同词证据时无法判断转述真伪，不能以相似度强行否决。 */
export function summarySupported(text: string, source: () => string, unchanged = false): boolean {
  const values = unchanged ? new Set<string>() : quantities(text);
  if (values.size) {
    const evidence = source();
    const original = quantities(evidence);
    for (const value of values) if (!original.has(value)) return false;
    if (payment.test(text) && contradictsPayments(text, evidence)) return false;
  }
  if (!text.includes("已")) return true;
  for (const sentence of text.split(/[。！；\n]/u)) {
    if (/[?？]|是否|并非|不确定|不能确认|假如|如果|声称|据说|以为|误传|否认/u.test(sentence)) continue;
    for (const match of sentence.matchAll(/已(?:经|(?!经))([\p{Script=Han}]{2})/gu)) {
      if (onlyDenied(source(), match[1]!)) return false;
    }
  }
  return true;
}

/** 只在完整句之间分离冲突。引语、条件和转折中的片段不能独立升级成事实。 */
export function supportedSentences(text: string, allows: (sentence: string, unchanged: boolean) => boolean, previous = "") {
  const split = (s: string) => s.split(/(?<=[。！？\n])/u);
  const old = new Set(split(previous).map(s => s.trim()));
  const parts = split(text);
  if (parts.length > 1 && /[“”「」『』"]|如果|假如|只要|除非/u.test(text)) {
    return allows(text, text === previous) ? text : "";
  }
  return parts.filter(part => !part.trim() || allows(part, old.has(part.trim()))).join("").trim();
}
