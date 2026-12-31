import { directPlayerClauses } from "./direct-player-clauses.js";
import { declinesDiscussion, implicitStopRemainder, threadMatches, threadSpeech } from "./character-thread.js";
import { hasConcernTime, sharedConcernDate, unsupportedConcernDate } from "./concern-window.js";

export type ConcernKind = "health" | "event";
export type ConcernTopic = { kind: ConcernKind; topicKey: string; closed: boolean; clause: string; stopped?: boolean; undated?: true };
export type ConcernSignal = {
  signalId: string; scopeKey: string; evidenceId: string; revision: number; topicKey: string;
  readonly sourceMessageId?: string;
  kind: ConcernKind; observedAt: string; eligibleAt: string; expiresAt: string; eventAt: string | null; timeDomain: string; status: string
};

const health = [["头疼", /头(?:疼|痛|不疼|不痛|已经不疼)/u], ["胃疼", /胃(?:痛|疼|不痛|不疼)/u],
["发烧", /发烧|发热|退烧/u], ["感冒", /感冒/u], ["身体不适", /不舒服|身体不适|舒服多了/u]] as const;
const events = ["面试", "考试", "复诊", "手术", "答辩", "比赛", "出差"];
const refuse = /(?:别|先不|不要|不用|不必|无需)(?:再|继续|老是|总是)?(?:主动)?(?:追问|问|打听|提醒|提起?|聊|谈|跟进|关心|担心)|不想再?(?:聊|谈|提|说)/u;
const change = /(?:推迟|延期|延后|提前|改期|调整|改|换|挪)了?(?:到|至|在|成|为)/u;
const canceled = /取消|不用去了|不去了|推迟|延期|延后|改期/u;
const recovered = /不疼|不痛|退烧|好了|好转|痊愈|没事了|舒服多了|没(?:有)?(?:再)?(?:头疼|头痛|胃疼|胃痛|发烧|感冒|不舒服)/u;

export function isConcernTopic(topic: string) {
  return events.includes(topic) || health.some(([key]) => key === topic);
}

/** 从整理出的描述定位要回读的主题。提及本身不能证明发生过。 */
export function mentionedConcernKeys(description: string) {
  const text = normalizeSymptoms(description);
  return [...health.filter(([, pattern]) => pattern.test(text)).map(([key]) => key),
    ...events.filter(key => text.includes(key))];
}

/** 只有紧邻且指向唯一的询问或本人陈述，才为下一条省略宾语的拒绝补上对象。 */
export function adjacentConcern(content: string, player: boolean) {
  const keys = player ? concernTopics(content).filter(t => !t.closed).map(t => t.topicKey)
    : mentionedConcernKeys(content).filter(key => isConcernQuestion(key, content));
  if (keys.length !== 1) return;
  const topicKey = keys[0]!;
  return { topicKey, kind: events.includes(topicKey) ? "event" as const : "health" as const };
}

function normalizeSymptoms(text: string) {
  return text.replace(/(?:现在|今天|还是|还|又|仍然|依旧|一直|有点)+(?=[疼痛])/gu, "");
}

// 角色主动提出帮忙也在向对方发问。不要混同为请玩家出力，或把下一件事算在前一个话题上。
function offersHelp(clause: string) {
  return /(?:要不要|用不用|需不需要|需要|想不想|想|要)(?:让)?我(?:来|去|一起|跟|和|帮|陪|替|给|带|接|送)|我(?:来|去)?(?:帮|陪|替|给|带|接|送|跟|和)[你您]|需要帮忙/u.test(clause);
}

// 角色向玩家求助时，活动的当事人是角色。疑问和陈述都要区分帮助的方向。
const forSelf = /(?:帮|陪|替|接|送|带)我|我(?:的|这次|那次)/u;
const questionForm = /[?？]|[吗呢么]$|怎么样|如何|[了好完]没$|疼不疼|痛不痛|好不好|去不去|要不要|用不用|需不需要/u;

// 只承接省略了对象的短问。后面跟着另一个宾语时，即便它不在已知主题里也不算。
const followUp = /^(?:[你您]|眼下|如今|现在|这会儿|今[天儿]|后来|可|还|都|感觉|准备得?|进行得?|进展|结果|过程)*(?:好点|好些|难受|怎么样|如何|顺利|疼不疼|痛不痛|疼|痛|去不去|去了|好|结束|通过|完|过|回来)(?:了|些|点|没|没有|吗|呢|么|啊|呀|吧|[?？])*$/u;

// 话题后只跟时间、阶段或语气时，仍是给后半句点题。出现新的动作或宾语则不推断两件事的关系。
const topicEnding = /^(?:的?事(?:情)?|那天|当天|之[前后]|的时候|这回|这次)?(?:也|还|已经|就|又|快|马上|要|将要)*(?:临近|到来?|来|开始|结束|完)?[了啊呀嘛啦]*$/u;

/** 独处时也可只说一句关心。若在发问，须核对问的是哪件事，短信可以没有问号。 */
export function addressesConcern(topic: string, speech: string) {
  const direct = threadSpeech(speech);
  return direct.clauses.some(line => questionForm.test(line))
    ? asksAbout(topic, direct) : conveysConcern(topic, speech);
}

/** 追问须落到对方的近况，谈论自己的经历或泛谈同类活动不占用他的机会。 */
export function isConcernQuestion(topic: string, speech: string) {
  return asksAbout(topic, threadSpeech(speech));
}

function asksAbout(topic: string, { speech: spoken, clauses }: ReturnType<typeof threadSpeech>) {
  if (!isConcernTopic(topic)) return false;
  const topicPattern = health.find(([key]) => key === topic)?.[1] ?? topic;
  let previousEnd = 0, previousTopicTail: string | undefined;
  for (const clause of clauses) {
    // 分句会移除转题词和他人的话。只有原话里也相邻的两个分句才能共用一个省略的宾语。
    const at = spoken.indexOf(clause, previousEnd);
    const adjacent = previousTopicTail !== undefined && at >= previousEnd && /^[\s，,。！!]*$/u.test(spoken.slice(previousEnd, at))
      && !/^(?:另|还有|对了|顺便|换个话题|说起来)/u.test(clause);
    if (at >= 0) previousEnd = at + clause.length;
    const question = questionForm.test(clause);
    const other = forSelf.test(clause) || /[他她]|(?:你|您)(?:的)?(?:朋友|同事|家人)|[你您]看过/u.test(clause);
    const named = !other && conveysConcern(topic, clause);
    const continuation = question && !other && adjacent && !mentionedConcernKeys(clause).length ? previousTopicTail : undefined;
    if (question && (named || continuation !== undefined && topicEnding.test(continuation)) && offersHelp(clause)) return true;
    if (question && named && (!events.includes(topic) ||
        /[你您]|准备|顺利|结束|怎么样|如何|紧张|还好|几点|进展|结果|通过|完[了没]|过[了没]|回来|取消|改期/u.test(clause) ||
        /^(?:了[吗没]|呢|[?？])/u.test(clause.split(topic).at(-1)!))) return true;
    // 前半句点题，后半句只问进展或感受。换了主语或另起一件事不跨句关联。
    if (continuation !== undefined && followUp.test(clause)) return true;
    previousTopicTail = named && at >= 0 && !question ? normalizeSymptoms(clause).split(topicPattern).at(-1) : undefined;
  }
  return false;
}

/** 只看实际台词。旁白、分享标签、别人的引文和角色自己的近况都不能代替向玩家的关怀。 */
export function conveysConcern(topic: string, speech: string) {
  const symptom = health.find(([key]) => key === topic)?.[1];
  return directPlayerClauses(speech).clauses.some(clause => {
    if (forSelf.test(clause) || /^(?:今天|昨晚|刚才|最近|现在)?我/u.test(clause) && !/[你您]/u.test(clause)) return false;
    const text = normalizeSymptoms(clause);
    if (symptom) return symptom.test(text);
    if (!events.includes(topic)) return threadMatches(topic, text);
    const at = text.indexOf(topic);
    // 观众对活动的讨论不是在问参与者的近况，亦不作为下一分句的追问对象。
    return at >= 0 && !/看(?:了|过|完|不看|没看)?(?:那|这|整|一|场|次|个|直播)*$|喜欢|听说过|围观|收看/u.test(text.slice(0, at)) &&
      !/^(?:的)?(?:直播|回放|录像|解说)/u.test(text.slice(at + topic.length));
  });
}

function eventUpdate(topicKey: string, line: string, stop: boolean): ConcernTopic | undefined {
  const changed = line.split(change);
  const latest = changed.at(-1)!;
  const clause = changed.length > 1 && hasConcernTime(latest) ? sharedConcernDate(changed[0]!, latest) + latest : latest;
  const tail = line.slice(line.indexOf(topicKey) + topicKey.length);
  const before = line.slice(0, line.indexOf(topicKey));
  // “并没有改到……”不确认新时刻，也不能冲掉已经确认的原安排。
  if (!stop && changed.length > 1 && /(?:没(?:有)?|并未|未|不(?:是|会|能|要|用)?|别|不曾|可能|打算|考虑)(?:被)?$/u.test(changed[0]!)) return;
  const negated = /没(?!事了)|尚未|并未|不曾|不会|不能|不要|暂不|未被|等到|等我|别取消|不取消/u.test(line);
  const finished = /结束|考完|面完/u.test(line) ||
    /^(?:也|都|已经|总算|终于|顺利)*(?:完成|完了|做完|通过了|回来|告一段落|解决了|没事了)/u.test(tail);
  const revised = changed.length > 1 || /更正|说错了|记错了/u.test(line);
  const closed = stop || /时间没定|时间未定|不是我|并非我/u.test(line) ||
    /(?:没有|不(?:再)?(?:用|会)?(?:去)?(?:参加|做)?)$/u.test(before) ||
    (revised ? !hasConcernTime(clause) || unsupportedConcernDate(clause) : !negated && (canceled.test(line) || finished));
  if (closed || hasConcernTime(clause) && !unsupportedConcernDate(clause))
    return { kind: "event", topicKey, closed, clause, ...(stop && { stopped: true }) };
}

const eventNames = new RegExp(events.join("|"), "gu");
function parallelEvents(line: string) {
  if (/[?？]|吗/u.test(line) || otherSubject.test(line)) return [line];
  const names = [...line.matchAll(eventNames)];
  const parts: string[] = [];
  let start = 0, date = "";
  for (let i = 1; i < names.length; i++) {
    const last = names[i - 1]!;
    const end = last.index + last[0].length;
    const gap = line.slice(end, names[i]!.index);
    if (!hasConcernTime(gap) || change.test(gap)) continue;
    const earlier = date + line.slice(start, end);
    parts.push(earlier);
    date = sharedConcernDate(earlier, gap);
    start = end;
  }
  parts.push(date + line.slice(start));
  return parts;
}

// 家人、被陪同者也可能与“我”出现在同一句，不把他们的病情或安排登记到玩家名下。
const otherSubject = /[他她你您]|别人|人家|小[\p{Script=Han}](?:说|现在|今天|又|有点|最近|要|的)|(?:^|我(?:的|家|们家)?|陪|带|替|给|送)(?:老?[爸妈爹娘哥姐弟妹叔婶姨舅姑嫂]|父亲|母亲|爱人|丈夫|妻子|老婆|老公|孩子|女儿|儿子|外公|外婆|爷爷|奶奶)/u;

/** 只看本人直述。同一句里的转折、改口和叫停只作用在它们各自指向的事情上。 */
export function concernTopics(text: string, includeUndated = false): ConcernTopic[] {
  const result: ConcernTopic[] = [];
  // 明确的请求可紧接着本人的陈述。引文、假设仍由原有的整段解析器先行约束。
  const { clauses } = threadSpeech(text.replace(/(?<=[\p{Script=Han}])(?=[你您](?:可以|能|能不能|记得)(?:再|到时候|有空)?(?:关心|问|提醒))/gu, "，"));
  let previous: ConcernTopic | undefined;
  const parts = clauses.flatMap(line => line.split(/但(?:是)?|不过|可是|而(?=我)|(?<=了)可(?=今天|明天)|(?<=了)(?=我|胃|头|刚才|现在)/u));
  for (const raw of parts.flatMap(parallelEvents)) {
    const clause = normalizeSymptoms(raw.normalize("NFKC").trim());
    const stop = refuse.test(clause) && !/不是不|并非不|不是让|你不想|别问[他她]|不用问[他她]/u.test(clause) &&
      (!/不想/u.test(clause) || declinesDiscussion(clause));
    if (!clause || /如果|假如|要是|的话|可能会|会不会|似乎|没准|听别人说/u.test(clause) ||
        !stop && /[?？]|吗|是否|是不是|了没$|怎么|几时|几点/u.test(clause)) continue;
    const subject = clause.replace(/(?:告诉|跟|和|向|对)[你您]说?/gu, "")
      .replace(/[你您](?=先?(?:别|不要|不用|不必))/u, "");
    const escort = subject.match(/^(.+?)(?:陪|送|带)(?=我)/u);
    if (otherSubject.test(escort && !mentionedConcernKeys(escort[1]!).length ? subject.slice(escort[0].length) : subject)) continue;

    const start = result.length;
    for (const [topicKey, pattern] of health) {
      if (!pattern.test(clause)) continue;
      const closed = stop || /不是我|并非我/u.test(clause) ||
        recovered.test(clause) && !/没(?:有)?(?:退烧|好|痊愈)|还没|并没|并不|不是不|尚未/u.test(clause);
      if (closed || /我|有点|今天|现在|一直|突然|又|^头[疼痛]|^胃[疼痛]|^发烧|^感冒/u.test(clause))
        result.push({ kind: "health", topicKey, closed, clause, ...(stop && { stopped: true }) });
    }
    for (const topicKey of events) {
      if (!clause.includes(topicKey)) continue;
      const event = eventUpdate(topicKey, clause, stop);
      if (event) result.push(event);
      // 未定日期的担心可留在角色原有牵挂里，不为它安排现实唤醒。
      else if (includeUndated && !hasConcernTime(clause) && !unsupportedConcernDate(clause) &&
          /担心|挂念|紧张|怕|焦虑/u.test(clause))
        result.push({ kind: "event", topicKey, clause, closed: false, undated: true });
    }
    if (result.length !== start) {
      previous = result.at(-1);
      continue;
    }

    // 未点名的“别问了”接续紧邻的事项。明确另有宾语时不能把所有牵挂都清掉。
    if (stop && implicitStopRemainder(clause.replace(refuse, ""))) {
      // 限制时段取叫停的原话，不把上文的日程误认成静默期限。
      if (previous) Object.assign(previous, { closed: true, stopped: true, clause });
      else result.push({ kind: "health", topicKey: "*", closed: true, stopped: true, clause });
    } else if (previous?.kind === "event" && !previous.stopped && /^(?:不对|说错了|其实|又|还是|现在)*(?:改|换|挪|推迟|延后|延期|取消|不去了)/u.test(clause)) {
      const updated = eventUpdate(previous.topicKey, sharedConcernDate(previous.clause, clause) + previous.topicKey + clause, false);
      if (updated) Object.assign(previous, updated);
    } else previous = undefined;
  }
  // 最后一次明确表态覆盖本条原件里的同题旧说法。
  return [...new Map(result.map(item => [item.topicKey, item])).values()];
}
