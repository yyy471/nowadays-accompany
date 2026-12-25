import { actionEndAt, inlineLiteralEnd, QUOTE_PAIRS } from "./dialogue-markup.js";

export type PlayerKind = "speech" | "action" | "thought" | "scene";
export type PlayerPart = { kind: PlayerKind; text: string };
export type PlayerSpan = PlayerPart & { from: number; to: number; marked: boolean };

const mind = /^(?:(?:我)?(?:心想|心里想|心中暗想|暗想|在心里(?:想|说|默念))|内心独白|心理[：:]|心声[：:])/u;
const tagged = /^(场景|动作|心理|心声|言语)[：:]\s*/u;
const names = { 场景: "scene", 动作: "action", 心理: "thought", 心声: "thought", 言语: "speech" } as const;
const speechLead = /^我[^“”「」『』"。！？\n]{0,46}(?:说|问|说着|问道|说道|回答|答道|喊道|低声道)[，,：:]\s*$/u;
const arrived = /^(?:我|我们)?(?:已(?:经)?|正|又|刚|终于|按约|如约)?(?:来到了?|抵达|走[到进入]|站在|推开|踏[进入]|赶到|回到|到达|坐在|敲响|到了)/u;
const weekday = /^(?:(?:这|本|下)(?:个)?)?(?:周[末一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天])(?:的?(?:凌晨|早上|上午|中午|午后|下午|傍晚|晚上|清晨|夜里))?/u;

function sceneTokens(content: string) {
  const field = /^【场景[：:]([^】\n]+)】/u.exec(content.trim())?.[1];
  if (!field || /[?？]|假如|如果|打算|计划|要不要|是否/u.test(field)) return [];
  return field.split(/[，,、。；;\s]+/u).filter(Boolean);
}

/** 周末只有确定到场或独立场景标记才切换。不能用消息发送日推算故事经过了几天。 */
export function calendarArrival(text: string): string | undefined {
  const lead = text.trim();
  const explicit = sceneTokens(lead).find(token => weekday.exec(token)?.[0] === token);
  if (explicit) return explicit;
  const end = actionEndAt(lead, 0, lead.length, true) + 1;
  const line = (end > 0 ? lead.slice(1, end - 1) : lead).trim().replace(/^场景[：:]\s*/u, "");
  const when = weekday.exec(line)?.[0];
  if (!when) return;
  const tail = line.slice(when.length).replace(/^[，,：:\s]+/u, "");
  if (!tail) return end > 0 && !/^(?:[，,\s]*)(?:如果|假如|要是|打算|计划|[？?]|这句|我们?再|我想|能不能|要不要)/u.test(lead.slice(end)) ? when : undefined;
  const clause = tail.split(/[。！!\n“「『"]/u, 1)[0]!;
  if (!arrived.test(clause) || /[?？]|(?:吗|吧|呢|的话)[，, ]?$|能不能|是不是|好不好|记得|提醒|别忘|来得及|[，,](?:行|可以|然后再|我们再)/u.test(clause)) return;
  return when;
}

// 玩家明确写出的时段才是表演时间。只取封闭的时间词，不复制玩家提供的场景正文到系统消息。
const period = /^(?:清晨|凌晨|一早|早上|上午|中午|午后|下午|傍晚|晚上|深夜|夜里|黄昏)$/u;
export function statedSceneTime(content: string) {
  const calendar = calendarArrival(content);
  if (calendar) return calendar;
  return sceneTokens(content).find(token => period.test(token));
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

/** 只把独立台词从无条件的表演动作中取出。不能剥掉否定、改口、转述、假设或同意的前提。 */
export function performedSpeech(content: string) {
  const spans = scanPlayerInput(content);
  // 带条件的场景不能剥掉后单独判定同意。普通地点、时段不充当发言证据。
  if (spans.some(p => p.kind === "scene" && /[假若否没不无未但才]|条件|前提|只要|除非|演练|排练|剧本|试戏|台词|玩笑|[?？]/u.test(p.text))) return;
  const parts = spans.filter(p => p.kind !== "scene");
  if (!parts.some(p => p.marked) || !parts.some(p => p.kind === "speech")) return;
  if (parts.some(p => p.kind === "thought" ||
      (p.kind === "action" && (!/^(?:我|轻轻|笑着|点头|走|抬|低头|挥手)/u.test(p.text) ||
        /[否没不无未别若假但才除仅只要]|条件|前提|同意|拒绝|答应|说好|取消|撤|改口|转述|复述|念|读|台词|剧本|学着|引用|打算|想着|嘲讽|反话|玩笑|开口前|对方|[“「『"？?]/u.test(p.text))))) return;
  if (parts.every(p => p.kind === "speech") && parts.length > 1) return;
  return parts;
}
