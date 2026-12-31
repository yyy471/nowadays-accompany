import { actionEndAt, inlineLiteralEnd, QUOTE_PAIRS, thoughtEndAt } from "./dialogue-markup.js";
import { hypothetical, metatext } from "./dialogue-example.js";

export type PlayerKind = "speech" | "action" | "thought" | "scene";
export type PlayerPart = { kind: PlayerKind; text: string };
export type PlayerSpan = PlayerPart & { from: number; to: number; marked: boolean };

const mind = /^(?:(?:我)?(?:心想|心里想|心中暗想|暗想|在心里(?:想|说|默念))|内心独白|心理[：:]|心声[：:])/u;
const tagged = /^(场景|动作|心理|心声|言语)[：:]\s*/u;
const names = { 场景: "scene", 动作: "action", 心理: "thought", 心声: "thought", 言语: "speech" } as const;
const speechLead = /^我[^“”「」『』"。！？\n]{0,46}(?:说|问|说着|问道|说道|回答|答道|喊道|低声道)[，,：:]\s*$/u;
const arrived = /^(?:我|我们)?(?:已(?:经)?|正|又|刚|终于|按约|如约)?(?:来到了?|抵达|走[到进入]|站在|推开|踏[进入]|赶到|回到|到达|坐在|敲响|到了)/u;
const weekday = /^(?:(?:这|本|下)(?:个)?)?(?:周[末一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天])(?:的?(?:凌晨|早上|上午|中午|午后|下午|傍晚|晚上|清晨|夜里))?/u;

const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const discussingTime = /^[，,\s]*(?:如果|假如|要是|打算|计划|[？?]|这句|我们?再|我想|能不能|要不要)/u;

/** 在场记和动作中按完整词判断，避免把地名中的单字当成独立动词或助词。 */
export function playerWords(text: string): string[] {
  return Array.from(wordSegmenter.segment(text), part => part.segment);
}

function sceneTokens(content: string) {
  const line = content.trim();
  const header = /^【(场景[：:])?([^【】\n]+)】/u.exec(line);
  if (!header) return [];
  const field = header[2]!;
  if (/[?？]|假如|如果|打算|计划|要不要|是否/u.test(field)) return [];
  const fields = field.split(/[，,、。；;\s]+/u).filter(Boolean);
  if (header[1]) return fields;
  // 场记可以先写环境短语，再分栏写间隔、日期、时段和钟点。只把连续且完整的时间字段交给时钟。
  const after = line.slice(header[0].length);
  if (hypothetical.test(field) || metatext.test(field) || /^\s*这句/u.test(after)) return [];
  const isTime = (value: string) => roomTimestamp(value) || sceneClockField(value);
  const start = fields.findIndex(isTime);
  if (start < 0 || fields.slice(0, start).some(token => !roomPlace(token) || /说|问|约|提醒|转述/u.test(token))) return [];
  const last = fields.at(-1);
  if (!last) return [];
  const time = fields.slice(start).join("");
  if (isTime(time)) return discussingTime.test(after) ? [] : [time];
  if (!roomPlace(last) || /(?:见面?|碰头|[吧吗呢])$/u.test(last)) return [];
  const when = fields.slice(start, -1).join("");
  return isTime(when) ? [when, last] : [];
}

/** 周末只有确定到场或独立场景标记才切换。不能用消息发送日推算故事经过了几天。 */
function weekdayArrival(lead: string): string | undefined {
  const end = actionEndAt(lead, 0, lead.length, true) + 1;
  const line = (end > 0 ? lead.slice(1, end - 1) : lead).trim().replace(/^场景[：:]\s*/u, "");
  const when = weekday.exec(line)?.[0];
  if (!when) return;
  const tail = line.slice(when.length).replace(/^[，,：:\s]+/u, "");
  if (!tail) return end > 0 && !discussingTime.test(lead.slice(end)) ? when : undefined;
  const clause = tail.split(/[。！!\n“「『"]/u, 1)[0]!;
  if (!arrived.test(clause) || /[?？]|(?:吗|吧|呢|的话)[，, ]?$|能不能|是不是|好不好|记得|提醒|别忘|来得及|[，,](?:行|可以|然后再|我们再)/u.test(clause)) return;
  return when;
}

// 群聊有独立的跨周场记，普通时段不推算日期。
const period = /^(?:清晨|凌晨|一早|早上|上午|中午|午后|下午|傍晚|晚上|深夜|夜里|黄昏)$/u;
function briefSceneTime(content: string) {
  const fields = sceneTokens(content);
  return fields.find(token => weekday.exec(token)?.[0] === token) ?? weekdayArrival(content.trim())
    ?? fields.find(token => period.test(token));
}

// 群聊的镜头常在同一天切换几次。严格识别独立场记中的钟点，不把“八点见”一类安排当成抵达。
const roomDate = /^(?:(?:(?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])月的?)?(?:(?:这|本|下)(?:个)?)?(?:周[末一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天])|次日|翌日|隔天|第二天)/u;
// 相隔数周再次到同一个地方，星期相同也不是同一趟出门。只在完整场记的时间字段上取这个前缀。
const roomElapsed = /^(?:(?:又?过了|过去了|隔了)[几一二两三四五六七八九十\d]{1,3}(?:天|周|个?星期|个?月|年)|[几一二两三四五六七八九十\d]{1,3}(?:天|周|个?星期|个?月|年)(?:以|之)?后|第[一二两三四五六七八九十\d]{1,3}(?:周|个?星期)|(?:又一|第[一二两三四五六七八九十\d]{1,3})个(?=(?:周|星期|礼拜)[一二三四五六日天末]))/u;
export function roomDateJump(storyTime: string, previous?: string) {
  const time = storyTime.normalize("NFKC");
  const gap = time.match(roomElapsed)?.[0];
  if (!gap) return false;
  // “第三周周三”从傍晚演到夜里仍是同一天。“又一个周三”每次都明确另起一天。
  if (previous && gap.startsWith("第")) {
    const date = time.slice(gap.length).replace(/^的/u, "").match(roomDate)?.[0];
    const before = previous.normalize("NFKC");
    if (date && before.startsWith(gap) && before.slice(gap.length).replace(/^的/u, "").startsWith(date)) return false;
  }
  return true;
}
const roomPeriod = /^的?(?:一早|凌晨|清晨|早晨|早上|上午|中午|午后|下午|傍晚|黄昏|晚上|夜晚|深夜|夜里|早|晚)/u;
const clockDigits = /^(?:[01]?\d|2[0-3])[:：][0-5]\d$/u;
const clockWords = /^(?:[01]?\d|2[0-3]|[零〇一二三四五六七八九两]|十[一二三四五六七八九]?|二十[一二三]?)[点时](?:整|半|[一三]刻|(?:[0-5]?\d|[零〇]?[一二三四五六七八九]|[二三四五]?十[一二三四五六七八九]?)分)?$/u;
function clockTime(value: string) {
  return clockDigits.test(value) || clockWords.test(value.replace(/(?:多|左右)$/u, ""));
}

// 同一套钟点词还用于找台词、旁白中的报时。是否在说“现在”由场记证据另行核对。
const mentionedClock = new RegExp(
  "(?:" + roomPeriod.source.slice(1) + ")?(?:" + clockDigits.source.slice(1, -1) + "|" + clockWords.source.slice(1, -1) + ")", "gu",
);
export function mentionedSceneClocks(text: string) {
  return text.match(mentionedClock) ?? [];
}
function roomTimestamp(field: string) {
  const time = field.normalize("NFKC");
  const gap = time.match(roomElapsed)?.[0];
  const tail = gap ? time.slice(gap.length).replace(/^的(?=周|星期|礼拜)/u, "") : time;
  const date = tail.match(roomDate)?.[0] ?? "";
  const rest = tail.slice(date.length).replace(roomPeriod, "");
  return rest ? clockTime(rest) : !!(gap || date);
}

// 只留玩家给出的相对坐标，起点由本窗那一轮的场记保存。序数周和“又一个周末”不推算经过时长。
export const sceneDurationCount = "(?:若干|[几数一二两三四五六七八九十百半0-9]{1,5})";
const calendarLength = sceneDurationCount + "(?:天|日|周|个?星期|个?月|年)";
const calendarGap = new RegExp(`^(?:(?:又?过(?:去)?了|隔了)${calendarLength}|${calendarLength}(?:[以之过]?后|过去了))`, "u");
export function elapsedSceneDate(time: string) {
  return calendarGap.test(time) ? sceneDatePrefix(time) : undefined;
}

/** 续写钟点时保留原场记的日期，不从系统日历推算星期。 */
export function sceneDatePrefix(time: string) {
  const date = /^\d{4}-\d{2}-\d{2}(?=[T\s]|$)/u.exec(time)?.[0];
  if (date) return date;
  const elapsed = time.match(calendarGap)?.[0] ?? time.match(roomElapsed)?.[0] ?? "";
  const tail = time.slice(elapsed.length);
  const rest = elapsed ? tail.replace(/^的(?=周|星期|礼拜)/u, "") : tail;
  const day = rest.match(roomDate)?.[0] ?? rest.match(/^第[一二两三四五六七八九十\d]{1,3}[天日]/u)?.[0];
  return day ? time.slice(0, time.length - rest.length + day.length) : elapsed;
}

export function sceneClockField(value: string) {
  const rest = value.slice(sceneDatePrefix(value).length).replace(/^T(?=\d)/u, "").trim().normalize("NFKC");
  const clock = rest.replace(roomPeriod, "");
  return !!rest && (!clock || clockTime(clock));
}

// 年月日和钟点之间需要分隔符。中文日期、时段和钟点可以直接相接。
function appendSceneClock(prefix: string, value: string) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(prefix) ? prefix + " " + value : prefix + value;
}

/** 只报钟点时，读取历史与保存场记都沿用同一幕的日期。 */
export function withSceneDate(value: string, previous: string) {
  if (sceneDatePrefix(value) || !sceneClockField(value)) return value;
  return appendSceneClock(sceneDatePrefix(previous), value);
}

const weekDays = "一二三四五六日";
/** 仅在独立的星期坐标内比较，绝不借用设备日期或把周几当成故事第几天。 */
export function sceneWeekday(time: string) {
  const date = sceneDatePrefix(time);
  const match = /^(?:([这本下])个?)?(?:周|星期|礼拜)([一二三四五六日天])$/u.exec(date);
  if (!match || (date !== time && !sceneClockField(time))) return;
  const index = weekDays.indexOf(match[2] === "天" ? "日" : match[2]!);
  return (match[1] === "下" ? weekDays.length : 0) + index;
}

/** “次日”在落账后必须有稳定的参照。越过周日保留周偏移，缺少起点则原样保留。 */
export function anchorSceneDay(stated: string, previous: string) {
  const relative = /^(?:次日|翌日|隔天)/u.exec(stated)?.[0];
  if (!relative) return stated;
  const day = sceneWeekday(previous);
  if (day === undefined || day + 1 >= weekDays.length * 2) return stated;
  const next = (day + 1 >= weekDays.length ? "下周" : "周") + weekDays[(day + 1) % weekDays.length];
  return next + stated.slice(relative.length);
}

/** 显式回拨当轮就按新时刻读历史。相对换幕尚未落账，只沿用跳时前可见的原件。 */
export function sceneTurnTime(previous: string | undefined, stated: string | undefined) {
  const at = previous !== undefined && stated ? withSceneDate(anchorSceneDay(stated, previous), previous) : previous;
  const relative = stated && (elapsedSceneDate(stated) || /^(?:次日|翌日|隔天)/u.test(at ?? ""));
  return { at, historyTime: relative ? previous : at };
}

/** 单聊接受明确的场记。相对换幕也要求完整时间或已到场，不能从约定中抽取钟点。 */
export function statedSceneTime(content: string) {
  const fields = sceneTokens(content);
  if (fields.some(field => calendarGap.test(field))) {
    const time = statedRoomElapsed(content) ?? statedRoomArrival(content)?.storyTime;
    return time && elapsedSceneDate(time) ? time : undefined;
  }
  if (fields.some(field => roomElapsed.test(field))) return;
  for (let i = 0; i < fields.length; ++i) {
    let time = fields[i]!;
    if (!sceneClockField(time) && sceneDatePrefix(time) !== time) continue;
    for (let j = i + 1; j < fields.length; j++) {
      const joined = appendSceneClock(time, fields[j]!);
      if (!sceneClockField(joined)) break;
      time = joined;
    }
    return time;
  }
  return weekdayArrival(content.trim());
}

export function calendarArrival(content: string) {
  const time = statedSceneTime(content);
  return time && sceneDatePrefix(time) ? time : undefined;
}

function roomPlace(field: string) {
  return !roomTimestamp(field) && !period.test(field) && !roomDate.test(field) && !roomDateJump(field) &&
    !/^[\d一二三四五六七八九十]+[点时]/u.test(field) && /^[\p{L}\d·-]{1,48}$/u.test(field) &&
    !/^(?:(?:[我你他她]们?|咱们|大家)?(?:想|有|要|去|在|到|来|走|约|准备|打算|说)|下雨|下雪|晴天|多云|阴天|大雨|小雨|雨天|台词)/u.test(field);
}

/** 有人把一件办完的事夹在钟点和地名之间。只取两端，绝不把中间的经过填成地址或代为结算。 */
function roomSceneDetail(time: string, middle: string, end: string) {
  if (!roomTimestamp(time) || !roomPlace(end) || !/(?:门[口前外内边旁]|入口|出口|路口|站台|台前|楼[上下]|[树桥檐灯]下|[边旁侧]|[里外]面|[东西南北]端)$/u.test(end)) return;
  // 无需识别具体活动。带完成标记的插句只作为经过，含条件或打算则保留原话，不推断到场。
  const words = playerWords(middle);
  if (words.some(word => /^(?:别|不|没|想|准备|就去|再去|要|才|的话|说|问|愿意|假设|回忆)$/u.test(word))) return;
  // 分词器可能把完成助词合并到前一个词。“好”也常出现在地名里，单独成词才作补语。
  if (words.some(word => /[了过完]$/u.test(word) || word === "好" || word === "已经"))
    return { storyTime: time, location: end };
  if (roomPlace(middle)) return { storyTime: time, location: middle, subLocation: end };
}

/** 只认独立场记中明确分开的日时和短地名。台词、计划和天气仍由人物按原话理解。 */
export function statedRoomArrival(content: string) {
  const fields = sceneTokens(content);
  // “三周后 周六下午 14:00”可以分开写。合并后仍须完整符合时间格式。
  if (fields.length > 5) return;
  for (let i = 0; i + 1 < fields.length && fields.length > 2;) {
    const left = fields[i]!, joined = left + fields[i + 1]!;
    if ((roomTimestamp(left) || period.test(left)) && roomTimestamp(joined)) fields.splice(i, 2, joined);
    else i++;
  }
  if (fields.length === 3) return roomSceneDetail(fields[0]!, fields[1]!, fields[2]!);
  if (fields.length !== 2) return;
  const storyTime = fields.find(roomTimestamp);
  const location = fields.find(roomPlace);
  if (!storyTime || !location) return;
  return { storyTime, location };
}

/** 单写经过了多久也能换日。要求整段场记都是时间，不用话中的约定推算日期或地点。 */
export function statedRoomElapsed(content: string) {
  const fields = sceneTokens(content);
  if (!fields[0] || fields.length > 3 || !roomDateJump(fields[0])) return;
  const time = fields.join("");
  if (roomTimestamp(time)) return time;
}

export function statedRoomTime(content: string) {
  return statedRoomArrival(content)?.storyTime ?? statedRoomElapsed(content) ?? briefSceneTime(content);
}

function plainKind(value: string): PlayerKind {
  if (speechLead.test(value) || calendarArrival(value)) return "action";
  return "speech";
}

/** 返回原文坐标，识别失败时整段保留。标点不完整、引用和转述不能拆成独立证据。 */
export function scanPlayerInput(value: string): PlayerSpan[] {
  const spans: PlayerSpan[] = [];
  const raw = (start: number, end: number) => {
    const line = value.slice(start, end);
    const text = line.trim();
    const from = start + line.indexOf(text);
    return { text, kind: plainKind(text), from, to: from + text.length, marked: false };
  };
  const fallback = () => value.trim() ? [raw(0, value.length)] : [];
  let start = 0;
  for (let i = 0; i < value.length;) {
    const literal = inlineLiteralEnd(value, i, value.length);
    if (literal) { i = literal; continue; }
    const open = value[i]!;
    const close = open === '"' ? '"' : QUOTE_PAIRS[open];
    if (!close && !"（(【*".includes(open)) { i++; continue; }
    const next = (close ? value.indexOf(close, i + 1) : actionEndAt(value, i, value.length, true)) + 1;
    if (next <= i + 1) return fallback();
    const before = raw(start, i);
    if (close && before.text && !speechLead.test(before.text)) return fallback();
    if (before.text) spans.push(before);
    const inner = value.slice(i + 1, next - 1);
    const tag = close ? null : tagged.exec(inner.trimStart());
    const kind = close ? "speech" : tag ? names[tag[1] as keyof typeof names] :
      mind.test(inner.trim()) ? "thought" : "action";
    const text = (tag ? inner.trimStart().slice(tag[0].length) : inner).trim();
    if (!text || (close && /[“”「」『』"]/u.test(text))) return fallback();
    const from = i + 1 + inner.trimEnd().length - text.length;
    spans.push({kind, text, from, to: from + text.length, marked: true});
    start = i = next;
  }
  const last = raw(start, value.length);
  if (last.text) spans.push(last);
  return spans;
}

/** 现场保留呼语、场记和引文原貌。独立移除心声，避免混合叙述或残缺引号触发整段回退后公开原稿。 */
export function publicRoomSceneText(value: string): string {
  const visible: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (!"（(【*".includes(value[i]!) || !mind.test(value.slice(i + 1).trimStart())) continue;
    const strong = value[i] === "*" && value[i - 1] === "*" && (i === 1 || /\s/u.test(value[i - 2]!))
      ? inlineLiteralEnd(value, i - 1, value.length) : null;
    const end = strong === null ? thoughtEndAt(value, i) : strong - 1;
    visible.push(value.slice(start, strong === null ? i : i - 1));
    // 心声漏写右括号时，余下的文字仍只保留在玩家自己的原稿中。
    start = end < 0 ? value.length : end + 1;
    i = start - 1;
  }
  if (!start) return value;
  return (visible.join("") + value.slice(start)).trim();
}

/** 公开稿本身保留顺序与类别，旧版消息、重生成、引用和压缩只需读取这一个来源。 */
export function publicPlayerText(parts: readonly PlayerPart[]): string {
  return parts.flatMap(({kind, text}) => {
    const s = text.trim();
    if (!s || kind === "thought") return [];
    // 粘贴已成对标注的一整段时，不再重复包装或改变原本的引号。
    if (kind === "speech" && /^(?:“[^“”]+”|「[^「」]+」|『[^『』]+』|"[^"]+")$/u.test(s)) return [s];
    if (kind === "action" && /^[（(]/u.test(s) && actionEndAt(s, 0, s.length, true) === s.length - 1 &&
        !mind.test(s.slice(1).trimStart()) && !tagged.test(s.slice(1).trimStart())) return [s];
    if (kind === "scene") return ["【场景：" + s + "】"];
    if (kind === "action") return ["（" + (mind.test(s) || tagged.test(s) ? "动作：" : "") + s + "）"];
    return ["“" + s + "”"];
  }).join("");
}

// “我”也可以是亲属、同事等人的领属语。只认明确第一人称和修饰发声方式的状语。
export function actionSpeechSource(action: string) {
  const cue = action.trim().replace(/[，,。！!：:\s]+$/u, "");
  const verb = /(?:说(?:道|着)?|问(?:道)?|喊(?:道)?|回答|答道)$/u.exec(cue);
  if (!verb) return;
  const lead = cue.slice(0, verb.index);
  if (lead === "我") return "self";
  if (/^我.+[声地着]$/u.test(lead)) {
    const words = playerWords(lead.slice(0, -1));
    if (words.length === 2 && words[0] === "我") return "self";
  }
  return "uncertain";
}

/** 只把独立台词从无条件的表演动作中取出。不能剥掉否定、改口、转述、假设或同意的前提。 */
export function performedSpeech(content: string, purpose: "affirmation" | "restriction" = "affirmation") {
  return spokenParts(scanPlayerInput(content), purpose);
}

const conditionalScene = /[假若否没不无未但才]|条件|前提|只要|除非|演练|排练|剧本|试戏|台词|玩笑|[?？]/u;

/** 归纳事实时，不能剥掉试戏、代读与说话人标记，让剩下的引语变成本人应允。动作仍可单独核对。 */
export function playerEvidenceSpans(content: string, use: "fact" | "topic" = "fact") {
  const spans = scanPlayerInput(content);
  if (!spans.some(p => p.marked) || spokenParts(spans, "affirmation")) return spans;
  // 普通场记旁的无引号台词也能点出话题，不据此确认事实或取得授权。
  if (use === "topic" && spans.every(p => p.kind === "speech" && !p.marked ||
      p.kind === "scene" && !conditionalScene.test(p.text))) return spans;
  return spans.filter(p => p.kind !== "speech");
}

function spokenParts(spans: PlayerSpan[], purpose: "affirmation" | "restriction") {
  // 带条件的场景不能剥掉后单独判定同意。普通地点、时段不充当发言证据。
  if (spans.some(p => p.kind === "scene" && conditionalScene.test(p.text))) return;
  const parts = spans.filter(p => p.kind !== "scene");
  if (!parts.some(p => p.kind === "speech")) return;
  if (!parts.some(p => p.marked)) {
    // 普通场记后直接说出的限制不要求另加引号。不能据此授权，也不拆开引述或夹在话中的场记。
    const lead = spans[0];
    if (purpose !== "restriction" || spans.length !== 2 || lead?.kind !== "scene" ||
        /转述|引用|原话|[“「『"]|(?:说|问|念|读|写道)[，,：:]?$/u.test(lead.text)) return;
  }
  // 省略主语的普通动作不遮住边界。它不能用于增加权限或升级成双向约定。
  for (const p of parts) {
    if (p.kind === "thought") return;
    if (p.kind !== "action") continue;
    if (actionSpeechSource(p.text) === "uncertain") return;
    if (/[否没不无未别若假但才除仅只要]|条件|前提|同意|拒绝|答应|说好|取消|撤|改口|转述|复述|念|读|台词|剧本|学着|引用|打算|想着|嘲讽|反话|玩笑|开口前|对方|[“「『"？?]/u.test(p.text)) return;
    if (/^(?:我|轻轻|笑着|点头|走|抬|低头|挥手)/u.test(p.text)) continue;
    if (purpose === "affirmation" || /^(?:他|她|你|别人)|(?:说|问|道|喊|模仿|代读)[，,。！!：:\s]*$/u.test(p.text)) return;
  }
  if (purpose === "affirmation" && parts.every(p => p.kind === "speech") && parts.length > 1) return;
  return parts;
}
