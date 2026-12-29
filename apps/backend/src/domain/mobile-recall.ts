import { classifyDialogueFact, requiresIndependentEvidence, sharesDetail } from "./dialogue-fact-classifier.js";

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
