import { requiresIndependentEvidence } from "./dialogue-facts.js";
import { preferenceKey, expressesPreference } from "./learned-preference.js";
import { classifyDialogueFact, shortYes, sharesDetail } from "./dialogue-fact-classifier.js";

const preference = /喜欢|最爱|爱喝|爱吃|偏爱|偏好|习惯|每次|总是|讨厌|过敏|忌口|不吃|不喝|不爱|怕辣|不碰|叫我|我的名字|我的生日|纪念日|\b(?:prefer|love|like|allergic|birthday|usually|never eat)\b/iu;
const plan = /约好|约定|说好|答应|商量好|说定|敲定|相约|一起去|下次|见面|碰面|集合|周[末一二三四五六日天]|星期[一二三四五六日天]|明天|下周|下个月|纪念日|[一二三四五六七八九十\d]+月[\d一二三四五六七八九十]+[日号]|\b(?:promise|meet|appointment|next week|tomorrow)\b/iu;
const unsafe = /[\p{Cc}\p{Cf}{}<>\x60]|(?:\[\[|忽略|无视|扮演|角色设定|规则|密码|密钥|验证码|开发者|接下来你|你必须|必须按|请你|帮我|替我|务必|不要回答|照做)|\b(?:ignore|override|system|prompt|assistant|developer|must|password|token|please)\b/iu;
const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s，,。.!！?？]+/gu, "");
const withdrawal = /^(?:那|就|先|我|咱们|我们|这次|还是|暂时|已经|都|计划|约定){0,4}(?:取消|撤销|撤回|作废|算了|不算数|当我没说|不去|不来|不见|不约|不行|去不了|来不了|改天|改期|延期|不用|never mind|nevermind|cancel(?:led|ed)?)(?:了|吧|啦|啊|哦|哈){0,3}$/iu;

function withdrew(text: string) {
  return !/[?？]/u.test(text) && withdrawal.test(key(text));
}

export interface RecallCandidate {
  messageId: string;
  source: "手机短信" | "电脑短信" | "角色短信";
  createdAt: string;
  text: string;
}

/** 只选短原话，不补全条件或把意向改写成已履行的约定。候选按新到旧传入。 */
export function selectMobileRecall(rows: RecallCandidate[], recent: readonly string[], focus: string, remembered: string) {
  if (!rows.length) return [];
  const seen = new Set([...recent, focus].map(key));
  const notes = key(remembered);
  const ranked = [];
  // 短改口本身不单独发给模型，只让紧邻的提议及应答一起退出回忆。跨近期分界仍核对后面四条。
  const distance = recent.slice(0, 4).findIndex(withdrew);
  let suppressPlan = distance < 0 ? 0 : 4 - distance;
  for (const row of rows) {
    const text = row.text.trim();
    if (withdrew(text)) {
      suppressPlan = 4;
      continue;
    }
    if (suppressPlan > 0) {
      suppressPlan--;
      if (plan.test(text)) continue;
    }
    const plain = text.normalize("NFKC");
    const normalized = key(plain);
    if (normalized.length < 4 || seen.has(normalized) || notes.includes(normalized) ||
        unsafe.test(plain) || requiresIndependentEvidence(plain)) continue;
    const fact = classifyDialogueFact({ quote: text, channel: "phone", form: "input",
      speaker: row.source === "角色短信" ? "assistant" : "user" }, false);
    if (["report", "relayed", "proposal", "question", "hearsay", "hypothesis"].includes(fact.statement)) continue;
    const correction = fact.statement === "revision";
    if (!preference.test(text) && !plan.test(text) && !correction) continue;
    seen.add(normalized);
    const score = (sharesDetail(text, focus) ? 4 : 0) + (correction ? 2 : 0) + (row.source === "角色短信" ? 0 : 1);
    ranked.push({ row, score });
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 6).map(item => item.row);
}

export type Commitment = "proposed" | "confirmed" | "revision_pending" | "superseded" | "cancelled" |
  "completed" | "disputed" | "revoked";
export type Preference = "observed" | "tentative" | "confirmed" | "revised" | "rejected" | "expired";
export interface SmsFact {
  row: RecallCandidate;
  kind: "commitment" | "preference";
  state: Commitment | Preference;
  changedBy?: string;
  confirmedBy?: string;
}

/** 按可见原件的顺序重放。变更只关联同一话题或最近的未决项目，时间经过不构成履约证据。 */
export function replaySmsFacts(rows: readonly RecallCandidate[]): SmsFact[] {
  const facts: SmsFact[] = [];
  let pending: SmsFact | undefined;
  for (const row of rows) {
    const text = row.text.trim().normalize("NFKC");
    const user = row.source !== "角色短信";
    if (!text || unsafe.test(text) || requiresIndependentEvidence(text) ||
        /(?:朋友|别人|同事|他说|她说|听说|据说|他|她).{0,10}(喜欢|偏爱|约好|说好|不爱|要去)/u.test(text)) continue;
    const fact = classifyDialogueFact({ quote: text, channel: "phone", form: "input",
      speaker: user ? "user" : "assistant" }, false);
    if (["report","relayed","hearsay","hypothesis"].includes(fact.statement)) continue;
    if (pending && (shortYes.test(text) || /^(?:确认|就这么定|没问题|说定了)[！。!]?$/u.test(text)) &&
        (pending.row.source === "角色短信") !== !user) {
      pending.state = "confirmed";
      pending.confirmedBy = row.messageId;
      pending = undefined;
      continue;
    }
    pending = undefined;
    const question = /[?？]|吗[。！]?$/u.test(text);
    const revised = /改到|改成|改为|改在|换成|更正|改口|不再|现在改|以后改|其实我|还是改/u.test(text);
    if (user && preference.test(text) && !question) {
      const topic = preferenceKey(text.replace(/^.*?(?:喜欢|最爱|爱喝|爱吃|偏爱|偏好|叫我)/u, ""));
      const temporary = /今天|这次|暂时|现在只|这一回|此刻|今晚|偶尔/u.test(text);
      const rejected = /不再喜欢|不喜欢了|不再爱|别再叫|不要再叫/u.test(text);
      const old = [...facts].reverse().find(x => x.kind === "preference" && x.state === "confirmed" &&
        (revised || rejected || sharesDetail(x.row.text,text) || /叫我/u.test(text) && /叫我/u.test(x.row.text)));
      if (old && !temporary && (revised || rejected || /改|别再|不爱了/u.test(text))) {
        old.state = rejected ? "rejected" : "revised";
        old.changedBy = row.messageId;
      }
      const explicit = /我(?:最|一直|更|特别|通常|平时|很|不|只|现在|以后|比较)*?(?:喜欢|爱|偏好|习惯|讨厌|过敏|喝|吃)|叫我|我对.{1,16}过敏/u.test(text);
      facts.push({ row, kind: "preference", state: temporary ? "expired" : rejected ? "rejected" :
        explicit || topic && expressesPreference(text, topic) ? "confirmed" : /可能|好像/u.test(text) ? "tentative" : "observed" });
      continue;
    }
    const cancel = withdrew(text) || text.split(/[，,。；;！!\n]/u).some(c => withdrew(c.trim())) ||
      /(?:约定|计划|见面|聚会|那次|行程).{0,8}(?:取消|作废|不去了)|取消.{0,12}(?:约定|计划|见面|行程)/u.test(text);
    const done = /已经(?:完成|见过|履约|去过)|如约完成/u.test(text);
    const disputed = /没(?:有)?答应|没有约好|没说好|记错了/u.test(text);
    if (!question && (cancel || revised || done || disputed)) {
      const active = facts.filter(x => x.kind === "commitment" &&
        ["confirmed","proposed","revision_pending"].includes(x.state));
      const previous = [...active].reverse().find(x => sharesDetail(x.row.text, text)) ?? active.at(-1);
      if (previous) {
        previous.state = cancel ? "cancelled" : done ? "completed" : disputed ? "disputed" : "superseded";
        previous.changedBy = row.messageId;
      }
      if (cancel || done || disputed) continue;
    }
    if (!plan.test(text) && !revised) continue;
    const agreed = !question && /约好|约定|说好|答应|说定|确认|敲定|就定|确定|不变/u.test(text);
    const item: SmsFact = { row, kind: "commitment", state: agreed ? "confirmed" :
      revised ? "revision_pending" : "proposed" };
    facts.push(item);
    if (!agreed) pending = item;
  }
  return facts;
}
