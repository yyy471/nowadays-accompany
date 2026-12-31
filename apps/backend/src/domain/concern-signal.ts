import { directPlayerClauses } from "./direct-player-clauses.js";
import { declinesDiscussion, threadMatches, threadSpeech } from "./character-thread.js";

export type ConcernKind = "health" | "event";
export type ConcernTopic = { kind: ConcernKind; topicKey: string; closed: boolean; clause: string };
export type ConcernSignal = {
  signalId: string; scopeKey: string; evidenceId: string; revision: number; topicKey: string;
  kind: ConcernKind; observedAt: string; eligibleAt: string; expiresAt: string; eventAt: string | null; timeDomain: string; status: string
};

const health = [["头疼", /头(?:疼|痛|不疼|不痛|已经不疼)/u], ["胃疼", /胃(?:痛|疼|不痛|不疼)/u],
["发烧", /发烧|发热|退烧/u], ["感冒", /感冒/u], ["身体不适", /不舒服|身体不适|舒服多了/u]] as const;
const events = ["面试", "考试", "复诊", "手术", "答辩", "比赛", "出差"];
const refuse = /(?:别|先不|不要)再?(?:问|追问|提|聊|跟进|关心)|不用(?:再)?(?:关心|追问|跟进|提醒|问|担心)/u;

function stopsConcern(clause: string) {
  return refuse.test(clause) || /不想再?聊/u.test(clause) && declinesDiscussion(clause);
}

/** 只看实际台词。旁白、分享标签、别人的引文和角色自己的近况都不能代替向玩家的关怀。 */
export function conveysConcern(topic: string, speech: string) {
  const symptom = health.find(([key]) => key === topic)?.[1];
  return directPlayerClauses(speech).clauses.some(clause => {
    if (/^(?:今天|昨晚|刚才|最近|现在)?我/u.test(clause) && !/[你您]/u.test(clause)) return false;
    // 口语里程度和时间副词可插在部位与症状之间。
    const text = clause.replace(/(?:现在|今天|还|又|仍然|依旧|一直|有点)+(?=[疼痛])/gu, "");
    return symptom ? symptom.test(text) : events.includes(topic) ? text.includes(topic) : threadMatches(topic, text);
  });
}

/** 只做本地明示识别。按本人、话题分别关闭，不用一个已解决的症状覆盖另一项日程。 */
export function concernTopics(text: string): ConcernTopic[] {
  const result: ConcernTopic[] = [];
  const { clauses } = threadSpeech(text);
  let unnamed = false;
  for (const clause of clauses) {
    const stop = stopsConcern(clause);
    if (/[他她你](?:也|的|有点|最近|又|今天)?(?:头|胃|发|要|不舒服)/u.test(clause)) continue;
    if (/(?:别人|人家|小[\p{Script=Han}])(?:说|现在|今天|又|有点|最近|要|的)?(?:头|胃|发烧|感冒|不舒服|面试)/u.test(clause) ||
        /如果|假如|要是|的话|可能会|会不会|似乎|没准|听别人说/u.test(clause) || !stop && /[?？]/u.test(clause)) continue;
    if (stop && !health.some(([, pattern]) => pattern.test(clause)) && !events.some(topic => clause.includes(topic))) {
      // 未点名的叫停接续刚才的话题，不能预先结清后面才提到的另一件事。
      if (!result.length) unnamed = true;
      else for (const previous of result) previous.closed = true;
      continue;
    }
    for (const [topicKey, pattern] of health) {
      if (!pattern.test(clause)) continue;
      const closed = stop || /不疼|不痛|退烧|好了|好转|痊愈|没事了|舒服多了|没(?:有)?(?:再)?(?:头疼|头痛|胃疼|发烧|感冒|不舒服)/u.test(clause);
      if (closed || /我|有点|今天|现在|一直|突然|又|^头[疼痛]|^胃[疼痛]/u.test(clause))
        result.push({ kind: "health", topicKey, closed, clause });
    }
    for (const topicKey of events) {
      if (!clause.includes(topicKey)) continue;
      // 已经开始准备或已经在路上仍是进行中，只有明确的结果或安排改变才关闭原信号。
      const resultText = clause.slice(clause.indexOf(topicKey) + topicKey.length);
      const closed = stop || !/没|尚未|并未|不曾|不会|不能|不要|暂不|未被|等到|等我/u.test(clause) &&
        (/取消|不用去了|不去了|推迟|改期|结束|考完|面完/u.test(clause) ||
          /^(?:也|都|已经|总算|终于|顺利)*(?:完成|完了|做完|通过了|回来|告一段落)/u.test(resultText));
      if (closed || /明天|后天|今天|今晚|下午|上午|明早|明晚|下周[一二三四五六日天]|明日|\d+点/u.test(clause))
        result.push({ kind: "event", topicKey, closed, clause });
    }
  }
  // 先明确拒绝关怀、没有可承接对象时仍按原有保守边界处理。
  if (unnamed) {
    if (!result.length) result.push({ kind: "health", topicKey: "*", closed: true, clause: text });
    else for (const item of result) item.closed = true;
  }
  // 先合并同一原件里的改口，再由存储层判断是否重放。不能先登记前半句，随后把叫停当成重复。
  return [...new Map(result.map(item => [item.topicKey, item])).values()];
}
