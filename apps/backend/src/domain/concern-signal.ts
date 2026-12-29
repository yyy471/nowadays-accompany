import { directPlayerClauses } from "./direct-player-clauses.js";

export type ConcernKind = "health" | "event";
export type ConcernTopic = { kind: ConcernKind; topicKey: string; closed: boolean; clause: string };
export type ConcernSignal = {
  signalId: string; scopeKey: string; evidenceId: string; revision: number; topicKey: string;
  kind: ConcernKind; eligibleAt: string; expiresAt: string; eventAt: string | null; timeDomain: string; status: string
};

const health = [["头疼", /头(?:疼|痛|不疼|不痛|已经不疼)/u], ["胃疼", /胃(?:痛|疼|不痛|不疼)/u],
["发烧", /发烧|发热|退烧/u], ["感冒", /感冒/u], ["身体不适", /不舒服|身体不适|舒服多了/u]] as const;
const events = ["面试", "考试", "复诊", "手术", "答辩", "比赛", "出差"];
const refuse = /别再?问|不用(?:再)?(?:关心|追问|跟进|提醒|问|担心)|不要(?:再)?(?:问|提|跟进|关心)|不想(?:再)?聊/u;

/** 只做本地明示识别。按本人、话题分别关闭，不用一个已解决的症状覆盖另一项日程。 */
export function concernTopics(text: string): ConcernTopic[] {
  const result: ConcernTopic[] = [];
  const { speech, clauses } = directPlayerClauses(text);
  const stop = refuse.test(speech);
  for (const clause of clauses) {
    if (/[他她你](?:也|的|有点|最近|又|今天)?(?:头|胃|发|要|不舒服)/u.test(clause)) continue;
    if (/(?:别人|人家|小[\p{Script=Han}])(?:说|现在|今天|又|有点|最近|要|的)?(?:头|胃|发烧|感冒|不舒服|面试)/u.test(clause) || /[?？]|如果|假如|要是|的话|可能会|会不会|似乎|没准|听别人说/u.test(clause)) continue;
    for (const [topicKey, pattern] of health) {
      if (!pattern.test(clause)) continue;
      const closed = stop || /不疼|不痛|退烧|好了|好转|痊愈|没事了|舒服多了|没(?:有)?(?:再)?(?:头疼|头痛|胃疼|发烧|感冒|不舒服)/u.test(clause);
      if (closed || /我|有点|今天|现在|一直|突然|又|^头[疼痛]|^胃[疼痛]/u.test(clause))
        result.push({ kind: "health", topicKey, closed, clause });
    }
    for (const topicKey of events) {
      if (!clause.includes(topicKey)) continue;
      const closed = stop || /取消|结束|考完|面完|已经|不用去了|不去了|推迟|改期/u.test(clause);
      if (closed || /明天|后天|今天|今晚|下午|上午|明早|明晚|下周[一二三四五六日天]|明日|\d+点/u.test(clause))
        result.push({ kind: "event", topicKey, closed, clause });
    }
  }
  if (stop && !result.length) result.push({ kind: "health", topicKey: "*", closed: true, clause: text });
  return result;
}
