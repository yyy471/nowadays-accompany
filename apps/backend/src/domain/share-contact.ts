import { localDateAndHourFromMs, localDateHourMs } from "./autonomy-clock.js";
import { AutonomyQuietPolicy, clockNumber } from "./autonomy-quiet-policy.js";
import { directPlayerClauses } from "./direct-player-clauses.js";
import { conveysReminder } from "./reminder-speech.js";
import { concernTopics, isConcernQuestion, mentionedConcernKeys } from "./concern-signal.js";
import { threadSpeech } from "./character-thread.js";
import { phoneSpeech } from "./phone-speech.js";

export type ContactSource = { content: string; createdAt: string; previousConcern?: () => string | undefined };

type Request = {
  stop: boolean;
  kind: "contact" | "reminder" | "topic";
  subject: string;
  period: string;
};

const period = /(?:接下来|未来)?(?:半个?小时|[一二两三四五六七八九十\d]+个?(?:小时|分钟))(?:之?内)?|(?:明天|明早|今晚|今天)?(?:早上|上午|下午|晚上|凌晨)?(?:[一二两三四五六七八九十\d]+点半?|\d{1,2}:\d{2})(?:以|之)?前|今(?:天晚上|晚|夜|天)|明早前|以后|今后|从今往后|暂时|现在/u;
const refusal = /^(?:不要|不用|不必|无需|别|停止|取消|关掉|停掉|我不想(?:再)?(?:接收|收到))/u;
const permission = /^(?:可以|能|欢迎|尽管|随时|照常|恢复|继续|请再)/u;
const particles = /[了啦哈吧啊呀哦呢~]+$/u;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

// 只接受主动要求。转述、条件句、动作描写由直聊公共解析器排除。
function request(raw: string, span: string, previous: string): Request | undefined {
  if (/的话|假装|扮演|台词|不是(?:说|让)|并非|(?:别|不用|不要)再?取消/u.test(raw)) return;
  // 先问后拒绝时，末句不继承问句的时限、对象，也不能从拆出的答话恢复联系权限。
  const tail = raw.slice(raw.lastIndexOf("?") + 1);
  if (tail !== raw) {
    // 可分离的动作和场记已由上游去掉，剩下的标记仍约束整段话。
    if (/[【】()]/u.test(raw)) return;
    const intent = request(tail, tail.match(period)?.[0] ?? "", "");
    return intent?.stop ? intent : undefined;
  }
  const clause = raw.replace(period, "").replace(/^(?:那|还是|你|请(?!再)|就|也|先|麻烦){1,5}/u, "")
    .replace(particles, "");
  const cancel = clause.match(/^(.*?)(?:的)?(?:提醒|通知|提示)(?:取消|关掉|停掉)$/u);
  if (cancel) return { stop: true, kind: "reminder", subject: cancel[1]!, period: span };
  const no = clause.match(refusal);
  const decision = no ?? clause.match(permission);
  if (!decision) return;
  const action = clause.slice(decision[0].length).replace(/^(?:你|再|来|主动|一直|总是|继续|给我|向我|帮我){1,5}/u, "");
  const base = { stop: !!no, period: span };
  if (/^(?:(?:联系|打扰|找)我?|(?:发(?:送|来)?(?:给我|我)?)?(?:任何|什么)?(?:消息|信息|短信)(?:给我|来?打扰我)?|发(?:给我|我)?)$/u.test(action))
    return { ...base, kind: "contact", subject: "" };
  const mention = action.match(/^(?:提起?|发)(?!醒|示)(.+)$/u);
  if (mention) {
    const subject = /^(?:这|那)(?:个|种|件事|类)?$/u.test(mention[1]!)
      ? previous.match(/^你(?:又|刚才)?(?:提起?|发)(.+?)了?$/u)?.[1] : mention[1];
    if (subject) return { ...base, kind: "topic", subject };
    return;
  }
  const reminder = action.match(/^(?:提醒|催促?|通知|提示|叫)我?(?:一下)?(?:去)?(.*)$/u)
    ?? action.match(/^(.*?)(?:的)?(?:提醒|通知|提示)(?:取消|关掉|停掉)?$/u);
  if (!reminder || /^(?:他|她|别人|他们|她们)/u.test(reminder[1]!)) return;
  const subject = reminder[1]!.replace(/^(?:全部|所有|任何|这类|这种|这件事)$/u, "");
  return { ...base, kind: "reminder", subject };
}

function requests(content: string) {
  const { speech, clauses, restrictionsOnly } = directPlayerClauses(content, "contact");
  const result: Request[] = [];
  let span = "", previous = "", cursor = 0;
  for (const clause of clauses) {
    const pos = speech.indexOf(clause, cursor);
    // “今晚在忙，别联系我”共用一个时间状语，下一句重新判断。
    if (/[。；;！!\n]/u.test(speech.slice(cursor, pos))) span = previous = "";
    cursor = pos + clause.length;
    const line = normalize(clause);
    span = line.match(period)?.[0] ?? span;
    const intent = request(line, span, previous);
    if (intent && (intent.stop || !restrictionsOnly)) result.push(intent);
    previous = line;
  }
  return result;
}

function until(rule: Request, created: number, zone?: string) {
  const span = rule.period;
  if (/以后|今后|从今往后/u.test(span) || (!span || span === "现在") && (rule.kind !== "contact" || !rule.stop)) return Infinity;
  if (/半个?小时/u.test(span)) return created + 30 * 60_000;
  const duration = span.match(/([一二两三四五六七八九十\d]+)个?(小时|分钟)/u);
  if (duration) return created + clockNumber(duration[1]!) * (duration[2] === "小时" ? 60 : 1) * 60_000;
  const { localDate, hour } = localDateAndHourFromMs(created, zone);
  const at = span.match(/([一二两三四五六七八九十\d]+)(?:点(半)?|:(\d{2}))/u);
  if (at) {
    let h = clockNumber(at[1]!);
    const m = at[2] ? 30 : Number(at[3] ?? 0);
    if (h > 23 || m > 59 || h < 0) return created;
    // 晚上十二点是本地当天结束的午夜。交给日历换日，不能从发言时刻累加固定时长。
    if (/晚上|今晚/u.test(span) && (h === 12 || h === 0)) h = 24;
    else if (/下午|晚上|今晚/u.test(span) && h < 12) h += 12;
    const sameDay = localDateHourMs(localDate, h, zone) + m * 60_000;
    return /明天|明早/u.test(span) || sameDay <= created && !/今天|今晚/u.test(span)
      ? localDateHourMs(localDate, 24 + h, zone) + m * 60_000 : sameDay;
  }
  if (span === "今天") return localDateHourMs(localDate, 24, zone);
  // 今晚延续至本地次日静默结束。未指定期限的临时免打扰也不永久生效。
  const quiet = new AutonomyQuietPolicy(zone);
  return quiet.next(hour < 7 ? created : localDateHourMs(localDate, 24, zone));
}

function reminds(subject: string, text: string) {
  if (subject) return conveysReminder(subject, text);
  return text.split(/[。！？!?\n；;]+/u).some(sentence => {
    const line = normalize(sentence);
    if (/^(?:刚才|今天|刚刚)?我(?!提醒你|催你|通知你)/u.test(line) && !line.includes("你")) return false;
    return /提醒|催|通知|记得|记着|别忘|赶紧|该|了吗|了没|时候了/u.test(line);
  });
}

/** 原件按主窗序号从新到旧。允许普通联系只解除普通静默，不冲掉另一事项的拒绝。 */
export function contactStopped(lines: readonly ContactSource[], content: string, now: string,
    zone?: string, delegatedTopic?: string) {
  const body = normalize(content).replace(/\p{P}/gu, "");
  const time = Date.parse(now);
  const allowed = new Set<string>();
  const speech = !delegatedTopic && lines.length ? phoneSpeech(content) : "";
  const asked = new Set(mentionedConcernKeys(speech).filter(topic => isConcernQuestion(topic, speech)));
  const reopened = new Set<string>();
  for (const line of lines) {
    const created = Date.parse(line.createdAt);
    if (!Number.isFinite(created) || created > time) continue;
    // 原信号已结清后，普通独处仍可能自行发问。只限制本人叫停的那一项，后来的主动重提可恢复。
    if (asked.size) {
      const topics = concernTopics(line.content);
      for (const item of topics) {
        const key = item.topicKey === "*" ? line.previousConcern?.() : item.topicKey;
        if (!key || !asked.has(key)) continue;
        if (!item.stopped) continue;
        const span = item.clause.match(period)?.[0] ?? "";
        if (time < until({ kind: "topic", subject: key, stop: true, period: span }, created, zone)) return true;
      }
      const invitation = line.content.replace(/(可以(?:再|继续)?追?问)我/gu, "$1");
      for (const clause of threadSpeech(invitation).clauses) {
        const named = /^(?:我想|我愿意|还是|[你您]?(?:现在)?可以)(?:再|继续)?(?:聊聊?|说说?|谈谈?|追?问问?|提起?)(?:我的?)?(.+?)$/u.exec(clause);
        if (named && !/[?？]/u.test(clause)) {
          for (const key of mentionedConcernKeys(named[1]!)) if (asked.delete(key)) reopened.add(key);
        }
      }
      for (const item of topics) if (!item.closed) asked.delete(item.topicKey);
    }
    for (const rule of requests(line.content).reverse()) {
      if (rule.kind === "topic" && !body.includes(rule.subject)) continue;
      if (rule.kind === "topic" && reopened.has(rule.subject)) continue;
      if (rule.kind === "reminder" && !reminds(rule.subject, content) &&
          !(delegatedTopic && (!rule.subject || conveysReminder(rule.subject, delegatedTopic)))) continue;
      if (time >= until(rule, created, zone)) continue;
      const scope = rule.kind + ":" + rule.subject;
      if (!rule.stop) allowed.add(scope);
      else if (!allowed.has(scope)) return true;
    }
  }
  return false;
}
