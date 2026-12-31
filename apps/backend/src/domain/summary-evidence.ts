import { emotionalCause, relationshipConclusion } from "./dialogue-excerpt.js";
import { directPlayerClauses } from "./direct-player-clauses.js";
import { classifyDialogueFact, sharesDetail } from "./dialogue-fact-classifier.js";
import { playerEvidenceSpans } from "./player-input.js";
import { readNumber } from "./novel.js";

// 限于可直接对照的计量单位。避开日期、相对时长、数量词和世界时间推算。
const quantity = /(?<![\d.])(\d{1,12}(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]{1,12})\s*(块钱|块|[美日欧港澳加新银金]?元|英镑|法郎|千米|公里|厘米|毫米|公斤|千克|毫克|毫升|摄氏度|%)(?!素|旦|年|件|音|气|神)/gu;
const units: Record<string, string> = { 块钱: "元", 块: "元", 千米: "公里", 千克: "公斤" };
// “块”也可能是实物的量词，只在明确的单价格式下认作金额。单价不为实付总额或不同周期作证。
const period = "(分钟|小时|天|日|晚|周|月|年|次|趟|公里|千米|公斤|斤)";
const rateAfter = new RegExp(String.raw`^[ \t]*(?:每|一|\/)[ \t]*${period}(?=$|[\s,、。!?;)”」])`, "u");
const rateBefore = new RegExp(String.raw`(?:每|一)${period}[ \t]*$`, "u");
const currency = /(?:元|英镑|法郎)(?:\/\S+)?$/u;
const kuaiMoneyBefore = /(?:还?剩(?:下|余)?|只剩|余下?|还有|共有|带了?|身上有?|手头有?|钱包里?有?|付给?了?|花了?|给了?|收下?了?|收到了?|收取了?|找回了?|退给?了?|退还了?|转给?了?|赚了?|赔给?了?|值|要价|标价|价钱|费用|余额|总共|合计|一共)\s*$/u;
const kuaiNonMoneyAfter = /^[ \t]*(?:石头|砖|木|肉|糖|饼|糕|表|布|铁|石|板|地|田|玉|金|银|冰|煤|皂|干|骨|皮|豆腐|蛋糕|面包|肥皂|手表|手帕|抹布|玻璃|瓦|牌|碑|纸|肉干|方糖)/u;

function isColloquialKuaiMoney(raw: string, matchIndex: number, tail: string): boolean {
  if (kuaiNonMoneyAfter.test(tail)) return false;
  if (!/^(?:$|[\s,、。！？!?;；)”」])/u.test(tail)) return false;
  const before = raw.slice(Math.max(0, matchIndex - 12), matchIndex);
  return kuaiMoneyBefore.test(before);
}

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
    if (unit === "块" && !per && !isColloquialKuaiMoney(raw, match.index, tail)) continue;
    if (unit === "块" && per && !suffix && !/^(?:$|[\s,、。!?;)”」])/u.test(tail)) continue;
    const n = amount!.includes(".") ? Number(amount) : readNumber(amount!);
    if (Number.isFinite(n) && n > 0) values.add(n + normalized + (per ? "/" + (units[per] ?? per) : ""));
  }
  return values;
}

// 只核对能明确分辨方向的收支。先按原话、再按分句取证，不能把甲的姓名、乙的动作与另一次的金额拼在一起。
const payment = /退还|退回|退给|退款|退了|收下|收到|收取|收了|收款|付款|付给|付清|付了|支付|垫付|转账|转给|交给|交了|(?<=[没未已])(?:付|收|退|交)/u;
const uncertain = /[？?]|假如|如果|要是|打算|准备|考虑|计划|要不要|可能|尚未|不曾|未曾|并未|没有|[没未][付交收退转支]|拒绝|据说|误传|否认|以为|不确定|别替|不要/u;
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

export function onlyDenied(source: string, action: string) {
  if (!action) return false;
  let denied = false;
  for (let i = source.indexOf(action); i >= 0; i = source.indexOf(action, i + action.length)) {
    const prefix = source.slice(Math.max(0, i - 3), i);
    if (/(?:没人|无人|未曾|没有|并未|并没|绝不|决不|并不|没|未|不)$/u.test(prefix)) denied = true;
    else if (!/(?:别|不要|禁止)$/u.test(prefix)) return false;
  }
  // 单独一句“别做”并不能证明没有发生。
  return denied;
}

const balanceAction = /花了|花掉|用掉|支出|付给|付了|支付|付清|垫付|转账|转给|交给|交了|扣了|扣除|赔给|赔了|买.{0,12}花|退给|退还给|退还|退回|退款|退了|收下|收到|收取|收了|收款|赚了|收入|找回|拿到|获得|领到|领了/u;
const balanceOutflow = /花了|花掉|用掉|支出|付给|付了|支付|付清|垫付|转账|转给|交给|交了|扣了|扣除|赔给|赔了|退给|退还给|买.{0,12}花/u;
const balanceInflow = /收下|收到|收取|收了|收款|赚了|收入|找回|拿到|获得|领到|领了/u;
const balanceRefund = /退还|退回|退款|退了/u;
const nonDeltaBefore = /(?:余额|余下|余款|还剩|剩余|剩下|共计|合计|总计|总额|总价|共|报价|单价|原价|标价|售价|定价|要价|价值|值|满|凑|限|顶多|最多|至少|超过|预算|原有|原本|本来|之前有|还差|差|折合|约合)\s*$/u;
const nonDeltaAfter = /^[ \t]*(?:的?(?:余额|余款|报价|单价|标价|原价|预算)|以上|以下|左右|上下)/u;
const genericHolder = /(?:钱|费用|金|款|费|元|他|她|它|我|你|自己|身上|手里|手头|余额|剩余|共有|资金|旅费|现金|钱包|账户|队伍|目前|当前|总共|合计|还剩|现有|昨天|今天|刚才|后来|另|大家|众人|合计|一共)$/u;

interface CurrencyHit {
  amount: number;
  unit: string;
  index: number;
  end: number;
}

export interface DerivedBalance {
  value: string;
  owner?: string;
}

function currencyHits(text: string): CurrencyHit[] {
  const hits: CurrencyHit[] = [];
  const raw = text.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "");
  for (const match of raw.matchAll(quantity)) {
    const [, amount, unit] = match;
    const normalized = units[unit!] ?? unit!;
    if (!currency.test(normalized)) continue;
    const end = match.index + match[0].length;
    const tail = raw.slice(end);
    const suffix = rateAfter.exec(tail)?.[1];
    const per = suffix ?? rateBefore.exec(raw.slice(Math.max(0, match.index - 16), match.index))?.[1];
    // 单价（如 30元/天）与非金额语境的“块”不参与余额推算。
    if (per) continue;
    if (unit === "块" && !isColloquialKuaiMoney(raw, match.index, tail)) continue;
    const n = amount!.includes(".") ? Number(amount) : readNumber(amount!);
    if (Number.isFinite(n) && n > 0) hits.push({ amount: n, unit: normalized, index: match.index, end });
  }
  return hits;
}

function extractOwner(prefix: string): string | undefined {
  const cleaned = prefix
    .split(/[，,；;。！？!?\n]/u)
    .at(-1)
    ?.replace(/(?:目前|当前|现在|身上|手里|手头|账户|钱包|总共|一共|共有|还?有|还?剩(?:下|余)?|只剩|剩余?|余下?|余额|余|持有|带着|约有|尚有)+$/gu, "")
    .trim() ?? "";
  const m = /(?:^|[：:“「\s])([\p{Script=Han}]{1,4})$/u.exec(cleaned);
  const name = m?.[1];
  return name && !genericHolder.test(name) ? name : undefined;
}

function extractClauseActor(clause: string, opIndex: number, speaker: string | undefined): string | undefined {
  const prefix = clause.slice(0, opIndex).replace(/(?:已经|已|刚刚|亲手|当面|实际|刚|又|也|随后|接着|顺手|再次|再)+$/gu, "");
  const subject = prefix.match(/(?:^|[，,：“「\s])([\p{Script=Han}]{1,4})$/u)?.[1];
  if (subject === "我") return speaker;
  if (subject && !genericHolder.test(subject)) return subject;
  return undefined;
}

function extractClauseRecipient(clause: string, opIndex: number): string | undefined {
  const name = clause
    .slice(opIndex)
    .match(/^(?:支付给|付给|交给|退还给|退给|转给|赔给|退回给?|退还)([\p{Script=Han}]{1,4}?)(?=[，。；！\d零一二两三四五六七八九十百]|$)/u)?.[1];
  return name && !name.includes("的") && !genericHolder.test(name) ? name : undefined;
}

/**
 * 仅在旧快照存在唯一明确币种余额，且本轮原文对同一持有人有确定、无歧义的已发生收支时，
 * 推导出带持有人归属的最终合法剩余金额；多主体、条件/假设句、中间余额或方向不明时一律保守不推导。
 */
export function derivedBalances(previousParty: string, turnText: string): DerivedBalance[] {
  const derived: DerivedBalance[] = [];
  if (!previousParty.trim() || !turnText.trim()) return derived;
  const rawPrev = previousParty.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "");
  const baseByUnit = new Map<string, { amount: number; owner: string | undefined }[]>();
  for (const hit of currencyHits(rawPrev)) {
    const list = baseByUnit.get(hit.unit) ?? [];
    list.push({ amount: hit.amount, owner: extractOwner(rawPrev.slice(0, hit.index)) });
    baseByUnit.set(hit.unit, list);
  }
  const singleBase = new Map<string, { amount: number; owner: string | undefined }>();
  for (const [unit, entries] of baseByUnit) {
    // 同一币种出现多次（即使数值相同，如两人各有 100 元）直接视作有歧义，不推导。
    if (entries.length === 1) singleBase.set(unit, entries[0]!);
  }
  if (!singleBase.size) return derived;

  const deltas = new Map<string, number[]>();
  const ambiguous = new Set<string>();
  const observedActors = new Map<string, Set<string>>();

  for (const rawLine of turnText.split("\n")) {
    const speakerMatch = rawLine.match(/^(?:#\d+ \[发送时间 [^\]]+\] )?\[([^\]·]{1,16})(?:·[^\]]+)?\]:\s*/u);
    const speaker = speakerMatch?.[1];
    const line = speakerMatch ? rawLine.slice(speakerMatch[0].length) : rawLine;
    let lastActor: string | undefined = speaker;

    for (const sentence of line.split(/(?<=[。！？!?；;])/u)) {
      // 整句带条件、假设、疑问或否定时先整句跳过，不拆分后半句当成真实交易。
      if (uncertain.test(sentence)) continue;
      const parts = sentence.split(/，|(?<!\d),|,(?!\d)/u);
      for (const clause of parts) {
        const op = balanceAction.exec(clause);
        if (!op) {
          // 非交易分句若引入了新人物主语，清空前句省略主语的继承，避免跨主体误绑。
          const plainActor = extractClauseActor(clause, clause.length, speaker);
          if (plainActor) lastActor = plainActor;
          continue;
        }
        const rawClause = clause.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "");
        const allHits = currencyHits(rawClause).filter(hit => singleBase.has(hit.unit));
        // 排除分句内的余额复述、单价、报价、预算等非交易金额。
        const txHits = allHits.filter(hit => {
          const before = rawClause.slice(Math.max(0, hit.index - 10), hit.index);
          const after = rawClause.slice(hit.end, hit.end + 10);
          return !nonDeltaBefore.test(before) && !nonDeltaAfter.test(after);
        });
        if (!txHits.length) continue;
        const explicitActor = extractClauseActor(clause, op.index, speaker);
        const actor = explicitActor ?? (/^(?:又|再|接着|随后|然后|顺便|并|并且)/u.test(clause.trim()) ? lastActor : undefined);
        if (explicitActor) lastActor = explicitActor;
        const recipient = extractClauseRecipient(clause, op.index);

        const byUnit = new Map<string, CurrencyHit[]>();
        for (const hit of txHits) {
          const list = byUnit.get(hit.unit) ?? [];
          list.push(hit);
          byUnit.set(hit.unit, list);
        }

        for (const [unit, hits] of byUnit) {
          if (ambiguous.has(unit)) continue;
          const base = singleBase.get(unit)!;
          // 同一分句同币种出现多笔交易金额，无法唯一确定，保守放弃该币种推导。
          if (hits.length !== 1) {
            ambiguous.add(unit);
            continue;
          }

          const isOut = balanceOutflow.test(op[0]);
          const isIn = balanceInflow.test(op[0]);
          const isRefundOnly = !isOut && !isIn && balanceRefund.test(op[0]);
          let sign: 1 | -1 | 0 = 0;

          if (base.owner) {
            const actorIsOwner = actor !== undefined && !different(actor, base.owner);
            const actorIsOther = actor !== undefined && different(actor, base.owner);
            const recipientIsOwner = recipient !== undefined && !different(recipient, base.owner);
            const recipientIsOther = recipient !== undefined && different(recipient, base.owner);

            if (isOut) {
              if (actorIsOwner && !recipientIsOwner) sign = -1;
              else if (actorIsOther && recipientIsOwner) sign = 1;
              else if (actorIsOther) continue; // 他人自己的支出，不影响当前余额持有人。
              else if (!actor && recipientIsOwner) sign = 1;
              else {
                ambiguous.add(unit);
                continue;
              }
            } else if (isIn) {
              if (actorIsOwner) sign = 1;
              else if (actorIsOther) continue; // 他人自己的收入，不影响当前余额持有人。
              else {
                ambiguous.add(unit);
                continue;
              }
            } else if (isRefundOnly) {
              if (actorIsOwner && recipientIsOther) sign = -1;
              else if (recipientIsOwner && !actorIsOwner) sign = 1;
              else if (actorIsOther && recipientIsOther) continue;
              else {
                // 未明确指向“退给谁/谁收到退款”的孤立“退了/退款”方向不明，保守放弃。
                ambiguous.add(unit);
                continue;
              }
            }
          } else {
            if (actor) {
              const seen = observedActors.get(unit) ?? new Set<string>();
              seen.add(actor);
              observedActors.set(unit, seen);
              if (seen.size > 1) {
                ambiguous.add(unit);
                continue;
              }
            }
            if (isOut && !isIn) sign = -1;
            else if (isIn && !isOut) sign = 1;
            else {
              ambiguous.add(unit);
              continue;
            }
          }

          if (sign === 0) continue;
          const list = deltas.get(unit) ?? [];
          list.push(sign * hits[0]!.amount);
          deltas.set(unit, list);
        }
      }
    }
  }

  for (const [unit, changes] of deltas) {
    if (ambiguous.has(unit) || !changes.length) continue;
    const base = singleBase.get(unit)!;
    let running = base.amount;
    for (const delta of changes) running = Math.round((running + delta) * 100) / 100;
    // 只放行本轮全部确定收支结算后的最终余额，并绑定原持有人归属。
    if (running > 0) derived.push({ value: running + unit, ...(base.owner ? { owner: base.owner } : {}) });
  }
  return derived;
}

export function derivedBalanceQuantities(previousParty: string, turnText: string): Set<string> {
  return new Set(derivedBalances(previousParty, turnText).map(item => item.value));
}

const balanceStateCue = /(?:还?剩|余下?|余额|手头有?|身上有?|钱包里?有?|共有|持有|带着|有)\s*$/u;

/** 推导余额只允许被同持有人的余额陈述消费，绝不授权虚构新交易（如“又付了70元”）或更换持有人（如“秦青剩70元”）。 */
function derivedBalanceJustifies(text: string, value: string, derived: readonly DerivedBalance[]): boolean {
  const entry = derived.find(item => item.value === value);
  if (!entry) return false;
  const raw = text.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "");
  let matchedAny = false;
  for (const sentence of raw.split(/(?<=[。！？!?；;\n])/u)) {
    const sentenceHits = currencyHits(sentence).filter(hit => hit.amount + hit.unit === value);
    if (!sentenceHits.length) continue;
    let sentenceOwner: string | undefined;
    for (const clause of sentence.split(/，|(?<!\d),|,(?!\d)/u)) {
      const clauseOwner = extractOwner(clause);
      if (clauseOwner) sentenceOwner = clauseOwner;
      const hits = currencyHits(clause).filter(hit => hit.amount + hit.unit === value);
      if (!hits.length) continue;
      for (const hit of hits) {
        matchedAny = true;
        const before = clause.slice(0, hit.index);
        // 若该数值直接由收支交易动词支配（如“又付了70元”“收到了70元”），禁止使用推导余额作证。
        if (balanceAction.test(before) && !balanceStateCue.test(before)) return false;
        if (!balanceStateCue.test(before)) return false;
        const localOwner = extractOwner(before) ?? sentenceOwner;
        if (entry.owner) {
          // 必须属于同一持有人；显式写给他人或完全无归属主语的他人句子一律拦截。
          if (!localOwner || different(localOwner, entry.owner)) return false;
        } else if (localOwner) {
          // 原余额未绑定具体持有人（如“余额100元”）时，不允许凭空挂到具名人物头上（如“秦青剩70元”）。
          return false;
        }
      }
    }
  }
  return matchedAny;
}

/** 只拦明确冲突。缺乏同词证据时无法判断转述真伪，不能以相似度强行否决。 */
export function summarySupported(
  text: string,
  source: () => string,
  unchanged = false,
  allowedDerived?: ReadonlySet<string> | readonly DerivedBalance[],
): boolean {
  const values = unchanged ? new Set<string>() : quantities(text);
  if (values.size) {
    const evidence = source();
    const original = quantities(evidence);
    for (const value of values) {
      if (original.has(value)) continue;
      const allowed = Array.isArray(allowedDerived)
        ? derivedBalanceJustifies(text, value, allowedDerived)
        : (allowedDerived as ReadonlySet<string> | undefined)?.has(value) === true;
      if (!allowed) return false;
    }
    if (payment.test(text) && contradictsPayments(text, evidence)) return false;
  }
  const checkExplicitVerbs = /(?:同意|答应|接受|批准|允诺|应允)/u.test(text);
  if (!text.includes("已") && !checkExplicitVerbs) return true;
  for (const sentence of text.split(/[。！；\n]/u)) {
    if (/[?？]|是否|并非|不确定|不能确认|假如|如果|要是|声称|据说|以为|误传|否认/u.test(sentence)) continue;
    for (const match of sentence.matchAll(/已(?:经|(?!经))([\p{Script=Han}]{2})/gu)) {
      if (onlyDenied(source(), match[1]!)) return false;
    }
    if (checkExplicitVerbs) {
      for (const match of sentence.matchAll(/(同意|答应|接受|批准|允诺|应允)/gu)) {
        const beforeVerb = sentence.slice(Math.max(0, match.index - 4), match.index);
        if (/(?:没|未|不|无意|拒绝|否认|难以|尚未|并非|别)$/u.test(beforeVerb)) continue;
        if (onlyDenied(source(), match[1]!)) return false;
      }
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

export interface SummarySource {
  sequence: number;
  speaker: "用户" | "角色";
  channel: string;
  /** 原件按来源标注，玩家输入仍按当时的现场或手机模式解析。 */
  inputChannel?: "scene" | "phone";
  text: string;
  excerpt: string;
  interrupted: boolean;
  spans: readonly { start: number; end: number }[];
  paired: number[];
}

export interface CausalUnit {
  text: string;
  sources: number[];
  grade: "A" | "B" | "C";
}

function summaryParts(text: string) {
  return text.split("\n").flatMap(line => {
    // 绝不把引号、条件或同一组带出处的因果陈述拆为独立结论。
    if (/[“”「」『』"]|如果|除非|假设|只要|^#\d+/u.test(line)) return [line];
    return line.split(/(?<=[。！？；])/u);
  }).map(s => s.trim()).filter(Boolean);
}

const motive = /(?:玩家|用户|对方).{0,20}(?:心里|其实|内心|故意|因为|想要|害怕|怕|担心|在意|动机|意图|犹豫|吃醋|生气|不安|希望|原谅|感到|觉得|喜欢|讨厌|伤心|失望|后悔)/u;
const acceptance = /(?:接受|原谅|同意|答应|和好|承诺)/u;
const negativeClause = /不(?!仅|但|过|如说)|没|未(?!来)|无人|并非|否认/u;
const normalizeStatement = (s: string) => s.trim().replace(/^[“「『"]?我?(?!们)/u, "").replace(/[。！!」”』"]+$/u, "");

/** 即使整理器只取名词，仍按原发言核对否定。改口要有本人的完整分句，另一人的同名细节不能解除否定。 */
export function preservesNegation(quote: string, detail: string) {
  if (!negativeClause.test(quote) && !negativeClause.test(detail)) return true;
  if (normalizeStatement(quote) === detail) return true;
  // 同一个细节出现在否定里时，不能把后面的“我…”一律当成改口。“我”也可能只是领属语。
  const parts = quote.split(/[，,。；;！？!?\n]/u).filter(s => s.includes(detail));
  const denied = parts.some(s => negativeClause.test(s));
  const { clauses } = directPlayerClauses(quote);
  if (negativeClause.test(detail)) return clauses.some(line => normalizeStatement(line) === detail);
  if (denied) {
    const last = parts.at(-1)!.trim();
    return !negativeClause.test(last) && clauses.includes(last) && /^我(?:本人|现在|如今|目前|其实|确实|已经|后来|改口|更正)/u.test(last);
  }
  return clauses.some(line => {
    if (negativeClause.test(line) || !line.includes(detail)) return false;
    return normalizeStatement(line) === detail || /^我(?!们|的)/u.test(line);
  });
}

/** 应允和内心归因必须保留原句的主语、对象及条件。证据不足时由上层保留带说话人的原件。 */
export function supportsPersonalAttribution(claim: string, quote: string) {
  const personal = motive.test(claim) || acceptance.test(claim) || /决定|打算|下定决心|打定主意/u.test(claim);
  const detail = normalizeStatement(claim.replace(/^.*?(?:玩家|用户|对方)(?:说|表示|自述)?[：:]?/u, ""));
  if (!detail || /[？?]/u.test(quote)) return false;
  return personal ? normalizeStatement(quote) === detail : preservesNegation(quote, detail);
}

/** 提问和转述常与对方的猜想共用同一个话题。即使双方都有出处，也不能因此认定本人表态。 */
export function playerStatement(quote: string, channel: "scene" | "phone") {
  // 反问有时也带未遂、玩笑等标记，通用分类只撤销行动结果，不一定把它标成问句。
  if (/[?？]/u.test(quote)) return false;
  const { statement } = classifyDialogueFact({ quote, channel, speaker: "user", form: "input" }, false);
  return !["question", "proposal", "hypothesis", "report", "hearsay", "relayed"].includes(statement);
}

// 场景里写下的动作有自己的意义，不能用角色随后的解读替它补一句玩家表态。
// 只有动作、没有台词时回到带说话人的原件。短信正文按发送内容读取。
function playerLines(sources: SummarySource[]) {
  return sources.flatMap(source => {
    if (source.speaker !== "用户" || source.interrupted) return [];
    const channel = source.inputChannel ?? (source.channel === "现场" ? "scene" : "phone");
    const lines = channel === "scene"
      ? playerEvidenceSpans(source.text).filter(p => p.kind === "speech").map(p => p.text)
      : [source.text];
    return lines.filter(quote => playerStatement(quote, channel));
  });
}

function supportsUnit(text: string, sources: SummarySource[], prior: string) {
  const original = sources.map(s => s.text).join("\n");
  // 编号只充当出处，不能用它为数值、次数或金额作证。
  const claimBody = text.replace(/#\d+/gu, "");
  // 已经弄清一件事和以后如何相处可以有不同答案。即使有人说“我们”，也保留是谁说的、对方怎样接的。
  if (relationshipConclusion(claimBody)) return false;
  if (!summarySupported(claimBody, () => prior + "\n" + original)) return false;
  if (emotionalCause.test(claimBody) && !emotionalCause.test(original) && !prior.includes(claimBody.trim())) return false;
  const attributed = /(?:^|[，,。；;])\s*(?:用户|玩家|对方)/u.test(claimBody);
  const response = /(?:用户|玩家|对方).{0,8}(?:道歉|认错|补偿|拒绝|答应|承诺)/u.test(claimBody);
  const affirmative = acceptance.test(text) && !/没|未|拒绝|不|是否|尚待|[？?]/u.test(text);
  const playerAssent = affirmative && /用户|玩家|对方/u.test(text);
  if (attributed || response || playerAssent || motive.test(claimBody)) {
    const lines = playerLines(sources);
    if (!lines.length) return false;
    if (response && !lines.some(line => /抱歉|对不起|道歉|错了|补偿|拒绝|不|没|答应|承诺/u.test(line))) return false;
    if (!lines.some(line => supportsPersonalAttribution(claimBody, line) &&
      (sharesDetail(line, claimBody) || claimBody.includes(line)))) return false;
  }
  if (affirmative && !playerAssent) {
    if (!sources.some(s => (!text.includes("角色") || s.speaker === "角色") && !s.interrupted && acceptance.test(s.text) &&
      !/没|未|不|拒绝|假如|如果|[？?]/u.test(s.text))) return false;
  }
  return true;
}

/** 原话必须由本批可见原件的完整区间重新拼出，不能转用模型给出的摘录。 */
export function archiveCausalUnit(s: SummarySource): CausalUnit {
  const prefix = "#" + s.sequence + " [" + s.speaker + "·" + s.channel + (s.interrupted ? "·中断未完成" : "") + "] ";
  const safe = !!s.excerpt && !!s.spans.length && s.spans.every((r, i) => r.start >= (s.spans[i - 1]?.end ?? 0) &&
    r.end <= s.text.length && r.start < r.end);
  const body = safe ? s.spans.map(r => s.text.slice(r.start, r.end)).join("［中段省略］") : "";
  return { text: prefix + (body ? "原话 " + JSON.stringify(body) : "原文未展开，history_lookup 回查"),
    grade: body ? "B" : "C", sources: [s.sequence] };
}

export const WINDOW_SUMMARY_CHARS = 800;

/** 当前核验和模型明确保留的整条材料优先。备用前史只用余下预算，不能每次回退都把整份旧摘要叠上来。 */
export function mergeArchivedSummary(previous: string, lines: readonly string[]) {
  const current = new Set(lines.filter(Boolean));
  const prior = [...new Set(previous.split("\n").filter(Boolean))];
  let remaining = WINDOW_SUMMARY_CHARS - [...current].join("\n").length;
  for (const line of [...prior].reverse()) {
    if (current.has(line)) continue;
    if (line.length + 1 > remaining) break;
    current.add(line);
    remaining -= line.length + 1;
  }
  // 明确续留的早期原话仍排在后来材料之前。
  return [...prior.filter(line => current.delete(line)), ...current].join("\n");
}

/** A 保留核实的单元，B 退回带身份的原话或原有摘要行，C 才留下回查索引。 */
export function verifyCausalUnits(summary: string, sources: SummarySource[], previous = ""): CausalUnit[] {
  const units: CausalUnit[] = [];
  const byId = new Map(sources.map(s => [s.sequence, s]));
  const restored = new Set<number>();
  const prior = previous.split("\n").map(text => ({ text,
    ids: Array.from(text.match(/^(?:\s*#\d+)+/u)?.[0].matchAll(/#(\d+)/gu) ?? [], m => Number(m[1])) }));
  const first = sources[0]?.sequence ?? 0;
  for (const text of summaryParts(summary)) {
    const ids = [...new Set(Array.from(text.matchAll(/#(\d+)/gu), m => Number(m[1])))];
    // 旧出处已越过回读左界，只沿用旧摘要的对应行。既不采用新的转述，也不拿本批无关原话填空。
    if (previous && ids.length && ids.every(id => id < first)) {
      const known = prior.filter(line => line.ids.some(id => ids.includes(id)));
      for (const line of known.length ? known : prior) {
        if (line.text) units.push({ text: line.text, grade: "B", sources: [] });
      }
      continue;
    }
    const local = ids.length ? sources.filter(s => ids.includes(s.sequence)) : sources;
    if ((!ids.length || ids.every(id => byId.has(id))) && supportsUnit(text, local, ids.length ? "" : previous)) {
      units.push({ text, grade: "A", sources: local.map(s => s.sequence) });
      continue;
    }
    const selected = new Set<number>();
    const target = local.length ? local : sources;
    // 兼容旧的无编号输出。用连续原词定位失败单元，只用相似度选择回退原话，绝不据此认定事实。
    const words = text.replace(/#\d+|用户|角色|玩家/gu, "").match(/[\p{L}\d]{2,}/gu) ?? [];
    const cues = words.flatMap(w => Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)));
    for (const s of target) {
      if (ids.length || cues.some(c => s.text.includes(c)) || (emotionalCause.test(text) && emotionalCause.test(s.text))) {
        selected.add(s.sequence);
        for (const id of s.paired) selected.add(id);
      }
    }
    if (!selected.size) for (const s of target) selected.add(s.sequence);
    for (const s of sources) {
      if (!selected.has(s.sequence) || restored.has(s.sequence)) continue;
      restored.add(s.sequence);
      units.push(archiveCausalUnit(s));
    }
  }
  return units;
}
