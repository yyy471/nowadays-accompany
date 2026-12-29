import { publishedForHistory } from "../../domain/room-observation.js";
import { recallTopics } from "../../domain/memory-query-tokens.js";
import { compareFactTime } from "../../domain/memory-fact.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { roomDateJump } from "../../domain/player-input.js";
import {
  actualPlacement, asksAboutBelongings, belongings, clockTime, currentOuting, dateWord, sceneText, schedule, visitDay, weighsSchedule,
} from "./room-outing.js";
import { ROOM_INTERACTION_WINDOW, roomOwnSpeech } from "../../domain/room-interaction.js";
import type { RoomRecallSource, RoomTurn } from "../../domain/room-turn.js";
import { excerptWithStance } from "../../domain/story-progress.js";
import { afterRoomVocative, playerSpeech } from "./room-address.js";

const explicitRecall = /记得|记[错反混岔漏]|记(?:的|得)?对不对|记的(?:是|对吗)|记不清|想不起|忘了|还记|来着|想确认|核对|查一[下查]|帮我(?:想想|找找|回忆)|说好的|照旧|remember|recall|last time/iu;
const firstMention = /第一[次回场]|最初|最早(?![能可得要几多])|起初|最老的|头一[回次]/u;
const prior = /上[次回]|那(?:年|天|晚|次|时候|会儿)|之前|先前|当时|最初|说好|说过|提过|约好|答应|反悔|原定|后来|最终|上周|昨天|昨晚|当初|以前|第一[次回]|最后|已经|改[成到为]|换[成为]/u;
const details = /在哪|放哪|谁.{1,8}[了过的]|怎么了|几点|几时|约的|写的|放的|去哪了|了[么吗没]/u;
const greeting = /^(?:你们|大家|各位|你俩)(?:最近|这几天|今天|昨天|周末)?(?:过得?)?(?:怎么样|还好吗)[?？]?$/u;

// 仅当玩家主动想起过往时才截取话题，临时想起的待办不算。
function reminder(text: string) {
  const clause = /(?:^|[。!！?？\n])\s*我(?:刚刚?|突然|才)?(?:想起|记起)(?:来了?|了)[，,：:\s]*(.+)/u.exec(text)?.[1];
  return clause && prior.test(clause) ? clause : "";
}

/** 按句识别回忆请求。疑问前一句可以交代话题，问完后的近况、叮嘱不参与匹配。 */
function recallSubject(text: string) {
  const parts = text.split(/(?<=[。!！?？\n])/u);
  const chosen = new Set<string>();
  for (const [i, part] of parts.entries()) {
    if (/要是|如果|假如/u.test(part) || greeting.test(part.trim())) continue;
    const asks = /[?？]|(?:吗|呢|么|没|没有|了吧)[\s”」]*$/u.test(part);
    const recall = asks ? explicitRecall.test(part) || prior.test(part) || details.test(part) || firstMention.test(part)
      : /我记得|还记得|记不清|想不起|来着|核对|想确认|remember|recall/iu.test(part);
    if (!recall) continue;
    const lead = parts[i - 1];
    if (lead && (prior.test(lead) || explicitRecall.test(part))) chosen.add(lead);
    chosen.add(part);
  }
  return [...chosen].join(" ");
}

const changed = /(?:改成|改为|改用|改到|换成|换掉|改口|更正|纠正|说错|记错|看错|取消|反悔|作废|不算|收回|撤回|不再|不用了|不要了|算了|不去|没答应|别答应|别用|不能用|敲定|决定|定了|说定|就用|最终|instead|cancelled|decided)/iu;
const generic = new Set([
  "上周 昨晚 前天 刚才 明早 今晚 今早 当天 当晚 明晚 以后 第一 第二 早上 上午 中午 午后 下午 晚上",
  "大家 你俩 咱们 我俩 这边 那边 这儿 那儿 人家 有人 谁来 是谁 哪个 几个",
  "说好 约好 忘了 来着 记错 反悔 决定 提醒 看看 问问 愿意 真的 要不要 结果 可以",
  "一点 一块 比较 想要 应该 一样 帮忙 一声 刚好 改成 新的 旧的 好的 的话 带来 出来 回去 起来 下来 过去 过来 回来 下去",
  "记的 对不对 第一次 提到 起了 群里 什么东西 一件事 另一 怎么说 想好",
  "remember whose which shall were there",
].join(" ").split(" "));
// 单独命中一个动作或属性时不足以把两个物件当成同一件。没有具体名词时仍允许按属性提问。
const attribute = /^(?:颜色|时间|几点|位置|地点|号码|名字|记号|样子|日期|地方|东西|写着|放在|放到|拿着|拿到|交给|带走|摆在|上面|下面|里面|旁边|.[了过的]|.{1,2}[上下旁里外]|[几一两二三四五六七八九十\d]+.)$/u;
const sceneTag = /^\s*【场景[：:][^】]*】/u;
const openReflection = /(?:聊|讲|说).{0,20}(?:最想记住|最难忘)|(?:最想记住|最难忘).{0,20}[?？]/u;
const privateTopic = /别提|保密|忘掉|不想说|别告诉|答应过|不要再|别说出去|不许说|不能说|不要提/u;
const nickname = /[那这][件样个只本把枚块片支双台张顶串朵]([\p{Script=Han}]{2,10}?)的/gu;
const appointment = /约|说好|答应|说定|定在|预订|准时|取消|见(?:[。！!？?，,\s]|$)/u;

/** 省略话题的改口只能接续同渠道、连续可见的上一段话。直接回复还须匹配原件版本。 */
function correctionAfter(lines: readonly RoomRecallSource[], index: number, time: boolean) {
  const line = lines[index]!;
  const following = lines.slice(index + 1, index + 1 + ROOM_INTERACTION_WINDOW);
  const nextUser = following.find(t => t.kind === "user");
  return [...following].reverse().find(next => {
    if (next.seq > line.seq + ROOM_INTERACTION_WINDOW || next.channel !== line.channel) return false;
    const body = sceneText(next).replace(sceneTag, "");
    const implicit = /(?:^|[，,。!！\s])(?:还是|我想|我)?(?:改|换成|反悔|说错)/u.test(body);
    if (/如果|要不|假如|[?？]/u.test(body) || !changed.test(body) && !(time && implicit && clockTime.test(body))) return false;
    if (next.replyToTurnId === line.turnId) return (next.replyToRevision ?? 1) === line.revision;
    if (line.kind !== "user" || next !== nextUser) return false;
    if (implicit) return following.slice(0, following.indexOf(next) + 1)
      .every((t, i) => t.channel === line.channel && t.seq === line.seq + i + 1);
    return anchors(line.content, []).some(term =>
      !attribute.test(term) && !changed.test(term) && !clockTime.test(term) && body.toLowerCase().includes(term));
  });
}

/** 玩家写过同名星期的现场、随后又已跨日，上一轮的安排就不再自动提示。仍可主动按原事查询。 */
function lastVisitEnd(lines: readonly RoomRecallSource[], day: string) {
  let visited = false, end = 0, when = "";
  for (const t of lines) {
    if (t.kind !== "user") continue;
    if (t.channel === "phone") {
      // 两次周六见面之间玩家可能只在手机报过“又到周三了”。只停用旧的同日提醒，不把短信当成换场。
      const today = visited && /^\s*(?:今天(?:是|已经是)?|又到|已经是)?(?:周|星期|礼拜)([一二三四五六日天])(?:了|啦)(?=[，,。！!\s]|$)/u.exec(t.content);
      if (today && today[1]!.replace("天", "日") !== day.slice(-1).replace("天", "日")) {
        end = t.seq - 1;
        visited = false;
      }
      continue;
    }
    const visit = visitDay(sceneText(t));
    if (!visit) continue;
    if (visit.jump && roomDateJump(visit.time, when)) end = t.seq;
    if (!visited || visit.jump || visit.day !== day) when = visit.time;
    if (visit.day === day) visited = true;
    else if (visited) {
      end = t.seq;
      visited = false;
    }
  }
  return end;
}

/** 只把日历作为被动提醒。入夜后不靠同一天的字样再提早上的事，主动问原话仍然可查。 */
function relevantDay(body: string, day: string, arrival: string) {
  const mention = dateWord.exec(body);
  if (!mention || mention[0] !== day || !(appointment.test(body) || clockTime.test(body))) return false;
  if (/(?:上次|上回|那次|那天|之前|原来|当时)(?:的)?\s*$/u.test(body.slice(0, mention.index))) return false;
  // “周四了，后天八点出发”给的是发消息的日子。后半段的钟点不能提到今天。
  const tail = body.slice(mention.index + day.length);
  const sameDay = tail.split(/明[日天早晚]|后天|次日|隔天|翌日|第二天/u, 1)[0]!;
  if (sameDay !== tail && !appointment.test(sameDay) && !clockTime.test(sameDay)) return false;
  const period = /^的?(凌晨|清晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)/u.exec(tail)?.[1];
  return !period || compareFactTime("story", period, arrival) !== -1;
}

function anchors(text: string, names: readonly string[]) {
  for (const name of names) if (name.trim()) text = text.replaceAll(name, " ");
  const query = text.normalize("NFKC").toLowerCase().slice(-500);
  // 长句的前半段常在交代近况，后半段才问物件。先找完这段里被拆成单字的词，再和普通词共享名额。
  const { tokens, extra } = recallTopics(query, query.length);
  // 量词后的别称和叠词常被拆成单字，仍可作为短语匹配。
  const labels = [...query.matchAll(nickname)].map(m => m[1]!);
  const repeated = [...query.matchAll(/(\p{Script=Han})一\1/gu)].map(m => m[0]);
  const topics = [...new Set([...labels, ...repeated, ...tokens, ...extra])].filter(term => !generic.has(term) &&
    !/^[放站坐躺走挂摆留装藏搁靠停]在$/u.test(term) &&
    term.length >= 2 && term.length <= 20 && !/^(?:周|星期|礼拜)[一二三四五六日天]$/u.test(term) &&
    !/^[\d一二三四五六七八九十两]+$/u.test(term) &&
    (/\p{Script=Han}|\d/u.test(term) || term.length >= 4));
  if (topics.length <= 18) return topics;
  const ordered = topics.map(term => ({ term, at: query.lastIndexOf(term) }))
    .sort((a, b) => a.at - b.at).map(t => t.term);
  return [...ordered.slice(0, 6), ...ordered.slice(-12)];
}

export type EarlierRoomLines = (before: number, distantTerms?: readonly string[]) => readonly RoomRecallSource[];

/** 一小段真实接话。缺人、换渠道、出现其他说话人或引用版本不符就收住，不能只因挨在一起就归为一件事。 */
function exchange(lines: readonly RoomRecallSource[], index: number) {
  const start = lines[index]!;
  const turns = [start];
  if (start.includesOtherSpeaker || privateTopic.test(start.content)) return turns;
  for (const next of lines.slice(index + 1, index + 4)) {
    if (next.kind !== "role" || next.includesOtherSpeaker || next.channel !== start.channel ||
        next.seq !== turns.at(-1)!.seq + 1 || privateTopic.test(next.content) ||
        !turns.some(t => t.turnId === next.replyToTurnId && t.revision === (next.replyToRevision ?? 1))) break;
    turns.push(next);
  }
  return turns;
}

/** 玩家主动邀请回味时，选一次不同成员确实接过的共同话题。原问题与当时的回答一同给出，不能据此认定今天仍然如此。 */
function sharedMoment(lines: readonly RoomRecallSource[], terms: readonly string[], before: number) {
  let best: { score: number; turns: RoomRecallSource[] } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i]!;
    if (start.kind !== "user" || start.seq > before - 20 || privateTopic.test(start.content)) continue;
    const turns = exchange(lines, i);
    const change = turns.findIndex((t, j) => j > 0 && changed.test(t.content));
    if (change > 0) turns.length = change;
    const speakers = new Set(turns.slice(1).map(t => t.name));
    if (speakers.size < 2) continue;
    const reaction = turns.some(t => t !== start && t.replyToTurnId !== start.turnId);
    const words = turns.slice(1).map(t => t.content).join("\n");
    const overlap = terms.filter(term => !attribute.test(term) && words.includes(term)).length;
    const score = overlap * 4 + (reaction ? 2 : 0) + speakers.size;
    if (!best || score > best.score) best = { score, turns };
  }
  return best?.turns ?? [];
}

/** 保留带命中词的原句和原文中的拒绝/改口。长动作常把实际问题挤出尾部节选。 */
function recallExcerpt(content: string, terms: readonly string[]) {
  const normal = excerptWithStance(content, 164);
  if (!normal.truncated || terms.some(t => normal.text.toLowerCase().includes(t))) return normal;
  const lower = content.toLowerCase();
  const at = terms.map(t => lower.indexOf(t)).find(i => i >= 0);
  if (at === undefined) return normal;
  const tail = excerptWithStance(content, 94).text;
  const start = Math.max(0, at - 22);
  const part = content.slice(start, start + 66).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  const other = content.indexOf(tail.split("…")[0]!);
  return { text: other >= 0 && other < start ? tail + "…" + part : part + "…" + tail, truncated: true };
}

/** 只凭别称定位到一条原话时，沿其中的实词补充后续交接。 */
function followObject(lines: readonly RoomRecallSource[], bodies: readonly string[], index: number,
    hits: readonly string[], names: readonly string[]) {
  const words = anchors(bodies[index]!, names).filter(t => !attribute.test(t) && !hits.includes(t));
  for (let i = lines.length - 1; i > index; i--) {
    if (privateTopic.test(bodies[i]!)) continue;
    for (const clause of bodies[i]!.split(/[。！!\n]/u)) {
      if (!actualPlacement(clause)) continue;
      const term = words.find(word => clause.includes(word));
      if (term) return { line: lines[i]!, term };
    }
  }
}

const refersToPrior = /(?:另(?:外)?一|第[二三四五]|[新旧]的那|[这那]两)[只个件把本枚封张份块支条台双](?:呢|[，,？?]|放哪|在哪|后来|当成|看成|是|有啥|有什么)|那[件本样个只张份]东西/u;
const aboutSpeech = /你.{0,8}(?:问(?:过|了)|怎么(?:说|问|形容|回答|回的|评价|叫)|说了什么)|原[句话]|大意/u;
const exchangeDetail = /怎么(?:说|答|回|接)的|接着(?:说|问|回)|还说|说下[次回]|说好|答应|承诺|约好|认领/u;
function followUp(text: string) {
  const reference = refersToPrior.exec(text);
  // 同一条内已经给出话题，不向前一轮借词。
  if (reference) {
    const lead = text.slice(0, reference.index);
    return !(/[?？]/u.test(lead) && recallSubject(lead));
  }
  return aboutSpeech.test(text) && !!recallSubject(text);
}

/** 只沿连续公开的追问借用最初的话题，绝不从同伴的猜测补题。 */
function previousTopic(question: RoomTurn, query: string, recent: readonly RoomTurn[]) {
  if (question.kind !== "user" || question.boundary || !followUp(query)) return;
  let seq = question.seq;
  for (let i = recent.length - 1; i >= 0 && seq > question.seq - ROOM_INTERACTION_WINDOW; i--) {
    const prior = recent[i]!;
    if (prior.seq >= question.seq) continue;
    seq--;
    if (prior.seq !== seq || !publishedForHistory(prior) || prior.boundary ||
        (prior.channel ?? "scene") !== (question.channel ?? "scene") || !sharedWith(prior.witnesses, question.witnesses)) break;
    if (prior.kind === "user") {
      const speech = playerSpeech(prior.content);
      if (followUp(speech)) continue;
      const topic = reminder(speech) || recallSubject(speech);
      return topic ? { text: topic, seq: prior.seq } : undefined;
    }
  }
}

/** 用当事人本次的问法定位原话，不复述角色卡、指示或私有状态。检索结果不参与阶段、世界书和关系判定。 */
export function roomRecallEvidence(question: RoomTurn | undefined, before: number,
    read: EarlierRoomLines | undefined, options: { excludedId?: string | null; recent?: readonly RoomTurn[] } = {}) {
  if (!read || before <= 1 || !question || !publishedForHistory(question) ||
      question.kind === "narrator") return [];
  const text = question.kind === "user"
    ? afterRoomVocative(question.content, question.before?.cast ?? []) ?? question.content : roomOwnSpeech(question);
  // 只有玩家亲自写明新一幕时，才捎上对应日子的约定。时间只作线索，不能推算相隔周数或宣告赴约。
  const arrival = question.kind === "user" && question.channel !== "phone" && question.boundary
    ? visitDay(text) : undefined;
  // “又一个周六”已明说有间隔，不能仅凭同一星期把上一回的安排当成当前提醒。
  const day = arrival?.jump ? undefined : arrival?.day;
  const body = text.replace(sceneTag, "");
  const spoken = question.kind === "user" ? playerSpeech(body) : body;
  const reminded = question.kind === "user" ? reminder(spoken) : "";
  const subject = reminded || recallSubject(spoken);
  const query = subject || spoken;
  const direct = question.kind === "user" && question.channel !== "phone" ? spoken : "";
  const lost = asksAboutBelongings(direct);
  const names = question.before?.cast?.map(s => s.name) ?? [];
  // 简短追问物件时须同时命中过去的存放或交接，不能凭语气词唤起旧话。
  const item = /(?:^|[。！!，,])\s*(?:我的|那[只个把张枚件])?([\p{L}\d]{2,10})呢[?？]?[”」]?\s*$/u.exec(direct)?.[1];
  const named = item && !refersToPrior.test(direct) && !subject &&
    !/^(?:你|我|大家|咱|他们|她们|现在|然后|不然|如果)|觉得|怎么办|怎么说|想法|意见|看法/u.test(item)
    ? anchors(item, names).filter(term => !attribute.test(term)) : [];
  // 追问沿用第一问的关键词。当前对话里自然会看到刚才的问答，旧原件必须在这一串追问之前发生。
  const topic = previousTopic(question, spoken, options.recent ?? []);
  const previous = topic?.text ?? "";
  const end = Math.min(before, topic?.seq ?? question.seq);
  const historyBefore = (terms?: string[]) =>
    read(end, terms).filter(t => t.turnId !== options.excludedId && t.seq < end);
  let recentHistory: RoomRecallSource[] | undefined;
  if (lost || named.length || weighsSchedule(direct)) {
    recentHistory = historyBefore();
    // 先划分日期，再排除不便重提的原件。换日与保密要求可能写在同一条里。
    const scope = !lost && named.length ? recentHistory : currentOuting(recentHistory, arrival, !lost);
    const history = scope.filter(t => !privateTopic.test(t.content));
    const recent = lost ? belongings(history) : named.length
      ? history.filter(t => t.content.normalize("NFKC").toLowerCase().split(/[。!\n]/u)
        .some(c => actualPlacement(c) && named.some(term => c.includes(term)))).slice(-4)
      : schedule(history);
    if (recent.length) return formatLines(recent, named);
  }
  const reflect = question.kind === "user" && openReflection.test(query) && !explicitRecall.test(query) &&
    !/不想|不要|不愿|别再|别提|别聊|别翻|先不|假如|如果|[?？].*[?？]/u.test(query);
  const recall = !!subject || !!previous;
  if (!day && !recall && !reflect) return [];
  const verifyTime = recall && (clockTime.test(query) || /几点|几时/u.test(query)) &&
    /改|约|定|记|确认|核对|对[不吗]|说好/u.test(query);
  const terms = recall || reflect ? anchors(query, names) : [];
  // 长追问里物件名可能只在开头出现。先保留原问题的实词，再让两问共享检索上限。
  const related = previous ? anchors(previous, names).filter(term => !attribute.test(term)) : [];
  terms.push(...related.filter(term => !terms.includes(term)).slice(0, 26 - terms.length));
  // 明确在追问另一件事时，不用当前场记的星期挤占原件的位置。
  if (day && (!recall || verifyTime || !terms.length)) terms.push(day);
  if (!terms.length && !verifyTime && !reflect) return [];
  // 询问第一回时，早于常规检索窗口的原件也得有机会入选。换人追问“另一只”同样保留原题的范围。
  const first = firstMention.test(previous || query);
  const distantTerms = first || explicitRecall.test(query + previous) || prior.test(query + previous)
    ? terms.filter(term => !attribute.test(term) && term !== day) : undefined;
  const lines = recentHistory && !distantTerms?.length ? recentHistory : historyBefore(distantTerms);
  if (!lines.length) return [];
  // 没有完整的对话时宁可不提示，不把“安静”这样的心情单独当成回忆依据。
  if (reflect) return formatLines(sharedMoment(lines, terms, question.seq), terms);
  const counts = new Map<string, number>();
  const visitEnd = day ? lastVisitEnd(lines, day) : 0;
  const bodies = lines.map(line => sceneText(line).normalize("NFKC").toLowerCase().replace(sceneTag, ""));
  const date = verifyTime ? query.match(dateWord)?.[0] : undefined;
  const sameDay = (body: string) => !date || (body.match(dateWord)?.[0] ?? date) === date;
  const matches = lines.map((line, index) => {
    const body = bodies[index]!;
    const hits = sameDay(body) ? terms.filter(term => body.includes(term) && (term !== day ||
      (line.seq > visitEnd && !sceneTag.test(sceneText(line)) && relevantDay(body, day, arrival!.time)))) : [];
    for (const term of hits) counts.set(term, 1 + (counts.get(term) ?? 0));
    return { line, index, hits };
  }).filter(row => row.hits.length);
  // 在许多棒里都出现的场地名和话题词不应盖过具体物件。不同问题各有一次选原话的机会。
  const weight = (term: string) => (1 + Math.min(4, term.length - 2) / 3) *
    Math.log2(1 + lines.length / counts.get(term)!);
  // 问到喜欢的某本书，不能再拿另一回“喜欢的店”凑数。没有命中具体物件时，仍可单问喜好。
  const preference = /^(?:喜欢|偏爱|讨厌|中意|感兴趣|合适|心动|满意)$/u;
  const hasSubject = matches.some(row => row.hits.some(term => !attribute.test(term) && !preference.test(term)));
  const weak = (term: string) => attribute.test(term) || (hasSubject && preference.test(term));
  const specific = hasSubject || matches.some(row => row.hits.some(term => preference.test(term)));
  if (!specific && !verifyTime && (!explicitRecall.test(query) || !details.test(query))) return [];
  const ranked = matches.filter(row => specific ? row.hits.some(term => !weak(term)) : !verifyTime).map(row => {
    const { line, hits } = row;
    const detail = hits.reduce((s, term) => s + weight(term) * (specific && weak(term) ? 0.25 : 1), 0);
    // 后来复问的句子往往逐字命中。让实际发生的动作、陈述先于同一个问题占用名额。
    const asks = /[?？][”」』"’\s]*$/u.test(line.content) &&
      !(line.kind === "user" && /^\s*[（(*]/u.test(bodies[row.index]!) &&
        hits.some(t => bodies[row.index]!.split(/[“「『"]/u, 1)[0]!.includes(t)));
    // 场记本身不能召回旧事。原话已有命中时，玩家写过的地名才有助分清发生在两处的同类物件。
    const place = line.kind === "user" && sceneText(line).match(sceneTag)?.[0];
    const samePlace = place && terms.some(t => !weak(t) && place.includes(t));
    const score = (detail + (line.kind === "user" ? 2 : 0) + (changed.test(line.content) ? 2 : 0) + (samePlace ? 4 : 0)) *
      (asks ? 0.55 : 1);
    return { ...row, score, detail, asks };
  }).sort((a, b) => b.score - a.score || b.line.seq - a.line.seq);
  const selected = new Set<RoomRecallSource>();
  const covered = new Set<string>();
  const add = (line: RoomRecallSource) => { if (selected.size < 4) selected.add(line); };
  // 只问约定的时刻、未复述题目时，沿最近一次明确的约定找同一段里的改期。
  if (verifyTime && !specific && appointment.test(query)) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const body = bodies[i]!;
      if (lines[i]!.kind !== "user" || !sameDay(body) || !clockTime.test(body) || !appointment.test(body) ||
          /如果|要不|假如|[?？]/u.test(body)) continue;
      const revised = correctionAfter(lines, i, true);
      if (revised && sameDay(revised.content)) { add(lines[i]!); add(revised); }
      break;
    }
  }
  if (first && ranked.length) {
    // “最早”问的是第一次的原件。相似度足够近才比较先后，零散撞词不能优先。
    const peak = Math.max(...ranked.map(row => row.detail));
    const initial = ranked.filter(row => !row.asks && row.detail >= peak * 0.75)
      .sort((a, b) => a.line.seq - b.line.seq)[0];
    if (initial) add(initial.line);
  }
  // 说过什么、是否应下，是一次问答。答复常不复述名词。优先保留同版连续接话，给后来改口留一席。
  let dialogue: readonly RoomRecallSource[] = [];
  if (reminded || aboutSpeech.test(query) || exchangeDetail.test(query)) {
    const topic = related.length ? related : terms;
    const candidates = ranked.map(row => ({
      ...row, overlap: row.hits.reduce((n, term) => n + (topic.includes(term) && !weak(term) ? weight(term) : 0), 0),
    })).filter(row => row.overlap > 0);
    const anchor = candidates.sort((a, b) => b.overlap - a.overlap ||
      (first ? a.line.seq - b.line.seq : b.score - a.score))[0];
    if (anchor) dialogue = exchange(lines, anchor.index);
    if (dialogue.length > 1) for (const t of dialogue) {
      if (selected.size >= 3) break;
      add(t);
    }
  }
  const labels = /在哪|放哪|哪[儿里]|位置|去[了向]/u.test(query)
    ? [...query.matchAll(nickname)].map(m => m[1]!) : [];
  // 单字动词不能独立召回。已命中同一话题时，再用体貌或修饰标记前的实字区分不同分句。
  const fragments = query.slice(-500).match(/\p{Script=Han}(?=[了过的])/gu);
  const cues = specific && fragments ? recallTopics(fragments.join(" ")).tokens : [];
  for (const { line, index, hits, asks } of ranked) {
    if (selected.size >= 4) break;
    if (dialogue.length > 1 && selected.size >= 3 && !selected.has(line)) continue;
    const extra = asks ? [] : cues.filter(c => bodies[index]!.includes(c));
    if (hits.every(t => covered.has(t) || (specific && weak(t))) && extra.every(c => covered.has(c))) continue;
    for (const cue of extra) covered.add(cue);
    add(line);
    for (const term of hits) covered.add(term);
    if (selected.size === 1 && hits.some(t => labels.includes(t)) && !actualPlacement(bodies[index]!)) {
      const next = followObject(lines, bodies, index, hits, names);
      if (next) { add(next.line); terms.push(next.term); }
    }
    const correction = correctionAfter(lines, index, verifyTime);
    if (correction && sameDay(correction.content)) add(correction);
  }
  // 早期明确的说法可能已经变过。把较新的同题原话一并交给角色判断，不自动宣告履约或覆盖旧版本。
  const top = ranked[0]?.score ?? 0;
  const supporting = ranked.filter(row => row.score >= 0.45 * top ||
    row.hits.some(term => counts.get(term) === 1) ||
    [...selected].some(t => t.turnId === row.line.replyToTurnId && t.revision === (row.line.replyToRevision ?? 1)));
  for (const { line } of [...supporting].sort((a, b) => b.line.seq - a.line.seq))
    if (changed.test(line.content)) add(line);
  for (const t of dialogue) add(t);
  for (const { line } of supporting) {
    if (selected.size >= 4) break;
    // 只有补足名额时才去重。原问答和直接改口即便同字，也要保留各自的发言位置。
    if (![...selected].some(t => t.kind === line.kind && t.name === line.name &&
        t.channel === line.channel && t.content === line.content)) add(line);
  }
  return formatLines([...selected].sort((a, b) => a.seq - b.seq),
    terms.filter(term => !specific || !weak(term)));
}

function formatLines(lines: readonly RoomRecallSource[], terms: readonly string[]) {
  return lines.map(t => {
    const name = t.kind === "user" ? "玩家" : t.kind === "narrator" ? "旁白" : t.name;
    const excerpt = recallExcerpt(t.content.trim(), terms);
    const text = "[第" + t.seq + "棒·" + (t.channel === "phone" ? "短信" : "现场") + "] " +
      (t.publicationKind ? "[中断]" : "") + (t.historicalAgreement ? "[历史约定，当前有效性待核实]" : "") + name + (excerpt.truncated ? "（节选）" : "") + "：" + excerpt.text;
    return { turnId: t.turnId, text };
  });
}

/** 导演只收可见引文，检索到的来源编号不进入模型。 */
export function roomRecollections(...args: Parameters<typeof roomRecallEvidence>) {
  return roomRecallEvidence(...args).map(row => row.text);
}
