import { z } from "zod";
import { readNumber } from "./novel.js";
import { AppError } from "./errors.js";
import { scanPlayerInput } from "./player-input.js";

const short = (n: number) => z.string().trim().min(1).max(n);
const words = z.array(short(60)).max(16).default([]);
export const entryPoint = z.object({
  from: z.int().positive(), start: z.int().positive(), through: z.int().nonnegative(),
  identity: z.enum(["native", "visitor", "original"]), role: short(100), background: z.string().trim().max(800).default(""),
}).strict().refine(row => row.from <= row.start && row.through >= row.start - 1, "请检查起点及授权阅读范围。");
export type EntryPoint = z.infer<typeof entryPoint>;
export const importReference = z.object({
  id: z.uuid(), title: short(100), entry: entryPoint, events: z.int().nonnegative(),
}).strict();
export type ImportReference = z.infer<typeof importReference>;

/** 事件均为后端私有，不能混入世界书、阅读索引、插图和行动提示。 */
export const clue = z.object({
  kind: z.enum(["site", "witness", "notice", "trace"]),
  privateTo: short(100).optional(),
  source: short(120), cues: words, text: short(800), delay: z.int().nonnegative().default(0),
});
export const originalEvent = z.object({
  id: short(60), chapter: z.int().positive(), kind: z.enum(["secret", "event"]),
  minute: z.int().nonnegative().nullable().default(null), requires: words,
  localMinute: z.int().min(0).max(1439).nullable().optional(),
  /** 该节点必须由玩家在当前分支亲自做出选择，等到时刻不构成授权。 */
  playerAction: short(140).optional(),
  condition: short(260), cues: words, place: short(100), intervention: z.string().max(260).default(""),
  outcome: short(450), witnesses: words, guard: words, clues: z.array(clue).min(1).max(6),
});
export type OriginalEvent = z.infer<typeof originalEvent>;
export interface Original {
  entry: EntryPoint;
  startMinute: number | null;
  events: OriginalEvent[];
}
interface Resolution {
  status: "settled" | "averted";
  at: number;
  approximate?: boolean;
  /** 见闻有出处。传闻和原著记忆均不能改变此处的结算结果。 */
  witnesses: string[];
  learned: Array<{ clue: number; by: string[]; learnedAt?: number; aliases?: string[];
    /** 后来转述给某人的原话。与当时同知者分开，不能用来解锁别的线索。 */
    told?: { listener: string; quote: string }[] }>;
}
export interface Timeline {
  elapsed: number;
  paused: number;
  /** 开局钟点不详时，在首次明确报时后推算。允许跨越换日。 */
  origin?: number;
  resolved: Record<string, Resolution>;
  blocked?: string;
}
export function initialTimeline(): Timeline {
  return { elapsed: 0, paused: 0, resolved: {} };
}

function numberOf(value: string) {
  const n = readNumber(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
const duration = /(?:等待|等候|原地等|休息|睡|停留|度过|过去|经过|快进|跳过|推进|赶路|过|闭关|再等|跳转|等上|等)了?\s*([零〇两一二三四五六七八九十百千万\d]+|半)个?(半)?(分钟|小时|钟头|时辰|天|日|周|星期|刻钟)/u;
const stamp = /(?:(明天|明日|次日|翌日|后天|后日|今天|今日))?(?:[\p{Script=Han}]{1,8}(?:时间|当地))?(清晨|凌晨|上午|下午|晚上|早上|中午)?([零〇两一二三四五六七八九十\d]{1,3})(?:点|时(?!间|刻)|[:：])([零〇两一二三四五六七八九十\d]{1,3}|半)?分?/u;

function clockAt(text: string) {
  const found = stamp.exec(text);
  if (!found) return null;
  let hour = numberOf(found[3]!);
  const min = found[4] === "半" ? 30 : numberOf(found[4] ?? "");
  if (hour < 12 && /下午|晚上|中午/u.test(found[2] ?? "")) hour += 12;
  if (hour === 12 && found[2] === "凌晨") hour = 0;
  if (hour > 23 || min > 59) return null;
  return { time: hour * 60 + min, day: found[1], offset: found.index };
}

const unquoted = (s: string) => s.normalize("NFKC").replace(/[“「『"][^”」』"]*[”」』"]/gu, "");
function currentOrigin(scene: EventScene, elapsed: number) {
  const clock = scene.clock?.split(/[，,、]/u).at(-1) ?? "";
  const opening = unquoted(scene.action).split(/[，,。；！\n]/u)[0]!.trim();
  for (const source of [clock, opening]) {
    const at = clockAt(source);
    if (at && at.offset < 6 && !at.day && !/等|睡|计划|要到|假如|如果|猜|大约|左右|将近|之前|以后|听说|约定|想|说|还没|再过|约好|会在|梦见|明天|问|到[早晚]?上?/u.test(source)) {
      return at.time - elapsed;
    }
  }
  return null;
}

export function explicitMinutes(action: string, startMinute: number | null, elapsed: number): number | null {
  // 场景中的明确跨度交给同一条时间线逐节点结算。周末等模糊日期没有锚点，不换算成天数。
  const first = scanPlayerInput(action)[0];
  if (first && (first.marked ? first.kind === "scene" || first.kind === "action" :
      /后[，, ]*(?:我|我们)?(?:已经|按约|如约)?(?:来到了?|走进|抵达|返回|回到)/u.test(first.text))) {
    const later = /^([零〇两一二三四五六七八九十百千万\d]+)(天|日|周|小时|分钟)(?:之|以)?后(?:$|[，,。 ]|我(?:又|已|来|走|回|到))/u.exec(first.text);
    if (later && !/[?？]|假如|如果|打算|计划|要不要|[吗呢吧]|是否|想要|约好/u.test(first.text)) {
      const scale = { 天: 1440, 日: 1440, 周: 10080, 小时: 60, 分钟: 1 };
      const amount = numberOf(later[1]!);
      if (amount) return Math.min(5256000, amount * scale[later[2] as keyof typeof scale]);
    }
  }
  // 对话中提及的约会、假设与否定句不能执行跳时。
  for (const line of unquoted(action).split(/[。！？\n；]/u)) {
    if (/假如|如果|要是|打算|(?<!按)计划|约好|别等|不等|不要|不用|并未|没有(?:等|睡|休息|推进)|是否|能不能|想问|不想|不愿|不必|不打算|不能|未曾|问他|会不会/u.test(line)) continue;
    const relative = duration.exec(line);
    if (relative) {
      const scale = { 分钟: 1, 小时: 60, 钟头: 60, 时辰: 120, 天: 1440, 日: 1440, 周: 10080, 星期: 10080, 刻钟: 15 };
      const amount = relative[1] === "半" ? 0.5 : numberOf(relative[1]!) + (relative[2] ? 0.5 : 0);
      return Math.min(5256000, Math.round(amount * scale[relative[3] as keyof typeof scale]));
    }
    const verb = /(?:等|直到|睡|推进|跳转|快进|休息|一直|工作)到/u.exec(line);
    if (startMinute === null || !verb) continue;
    const when = clockAt(line.slice(verb.index + verb[0].length).trim());
    if (!when || when.offset > 1) continue;
    const days = when.day?.startsWith("后") ? 2 : when.day && !when.day.startsWith("今") ? 1 : 0;
    const delta = when.time + days * 1440 - (startMinute + elapsed) % 1440;
    return delta < 0 ? (when.day ? null : delta + 1440) : delta;
  }
  return null;
}

function scheduled(item: OriginalEvent, origin: number | null) {
  if (item.minute !== null || item.kind === "secret" || origin === null) return item.minute;
  const condition = clockAt(item.condition);
  const absolute = item.localMinute ?? (condition?.offset === 0 && !condition.day &&
    !/前后|大约|左右|之前|以后|如果|可能|约在|据说/u.test(item.condition) ? condition.time : null);
  return absolute === null ? null : Math.max(0, absolute - origin);
}

export interface EventScene {
  action: string; place: string; people: string[]; history: string; situation: string; clock?: string;
  known?: string[];
  publicHistory?: string;
  background: "pause" | "natural" | "active"; jump?: number | undefined;
}

export const ruling = z.object({
  id: short(60), decision: z.enum(["wait", "deny", "avert", "occur", "choice", "learn", "recount"]),
  via: z.int().nonnegative().nullable().default(null),
  present: words,
  actionQuote: z.string().trim().max(300).nullish(),
  also: z.array(z.object({ via: z.int().nonnegative(), present: words })).max(5).optional(),
  aliases: words.optional(),
});
export type Ruling = z.infer<typeof ruling>;
export interface EventReview {
  candidates: OriginalEvent[]; timeline: Timeline; jump: number | null;
  due: Set<string>; prior: number;
  times: Map<string, number>;
  /** 同章跨过的无钟点变化只强制核对，不强制发生。 */
  crossed: Map<string, number>;
}
function matches(source: string, cues: string[]) {
  return cues.some(key => key.length >= 2 && source.includes(key));
}

/** “辨认末页”也可写成“翻到末页，仔细辨认”。只把已接触过的秘密送回裁决，不授予新见闻。 */
function followsClue(action: string, item: OriginalEvent, completed: Resolution | undefined) {
  if (item.kind !== "secret" || !completed?.learned.length || !action) return false;
  const phrases = action.split(/[。！？；\n]/u);
  return item.clues.some((clue, i) => !completed.learned.some(row => row.clue === i) &&
    clue.cues.some(key => {
      for (let cut = 2; cut <= key.length - 2; cut++) {
        const left = key.slice(0, cut), right = key.slice(cut);
        if (phrases.some(s => s.includes(left) && s.includes(right))) return true;
      }
      return false;
    }));
}
const investigatePast = /(?:刚才|刚刚|刚发生|发生了什么|到底怎么|之前|后来|结果|目击|亲眼|亲历|在岗|查问|核对|记录|听说|打听|打探|追查|痕迹|遗迹|遗址|遗留|通报|报告|公告|查阅|询问|请教|回看|过后|现在.{0,5}什么样|事发)/u;
const availableRecord = /(?:在岗|当班|值班|值守|目击[者的]|亲历[者的]|见证人|在场的|日志|实录|影像|录像|记录|监控|留影|值夜|一直在)/u;

function soughtWitness(name: string, scene: EventScene) {
  if (!scene.known?.includes(name)) return false;
  const action = unquoted(scene.action);
  if (/假如|如果|打算|没有找到|没找[到着]|未找到|不去找|会不会/u.test(action)) return false;
  return /(?:找到|见到|找到过|找到了|赶到|走到|联系上|找到当时|叫来|碰到|遇到).{0,45}(?:问|打听|请教|求证|核对)/u.test(action) &&
    (action.includes(name) || !scene.known.some(n => action.includes(n)) && /目击|亲历|见证|在场|在岗/u.test(action));
}

/** 远方事件的现场可能写成多个地点。只对照已经出现过的地点，不接受玩家临时自称在某处。 */
export function canRecount(source: string, scene: EventScene) {
  if (!availableRecord.test(scene.action)) return false;
  const places = [scene.place, scene.situation, scene.publicHistory ?? scene.history];
  return source.split(/[；;、，,]/u).some(part => {
    const name = part.trim();
    return name.length >= 2 && places.some(s => s.includes(name.slice(0, 4)));
  });
}

/** 日期是故事内部的相对分钟，不套用公历。一次行动跨过多个节点时逐个检查，暂停只冻结远方主线。 */
export function reviewEvents(original: Original, state: Timeline, scene: EventScene): EventReview {
  const timeline = structuredClone(state);
  const origin = original.startMinute ?? timeline.origin ?? currentOrigin(scene, state.elapsed);
  if (origin !== null && original.startMinute === null) timeline.origin = origin;
  const jump = scene.jump ?? explicitMinutes(scene.action, origin, state.elapsed);
  timeline.elapsed += jump ?? 0;
  if (scene.background === "pause") timeline.paused += jump ?? 0;
  const text = scene.action || scene.history.slice(-350);
  const due = new Set<string>();
  const times = new Map<string, number>();
  const near: Array<{ item: OriginalEvent; score: number }> = [];
  const all = new Map(original.events.map(e => [e.id, e]));
  for (const item of original.events) {
    const completed = timeline.resolved[item.id];
    if (completed?.status === "averted" || completed?.learned.length === item.clues.length) continue;
    const inPlace = matches(scene.place, [item.place]) || matches(item.place, [scene.place]);
    const investigate = item.clues.some(c => matches(text, [c.source, ...c.cues]));
    const relevant = matches(text, item.cues);
    const moment = scheduled(item, origin);
    if (!completed && moment !== null) {
      const time = moment + (inPlace ? 0 : timeline.paused);
      times.set(item.id, time);
      if (time <= timeline.elapsed && (inPlace || scene.background !== "pause")) due.add(item.id);
    }
    if (due.has(item.id) || state.blocked === item.id) continue;
    const followUp = followsClue(scene.action, item, completed);
    if (scene.background === "pause" && !inPlace && !investigate && !relevant && !followUp) continue;
    const lookingBack = completed && (investigatePast.test(text) || jump !== null && item.kind === "event");
    const local = lookingBack && item.clues.some(c => c.kind === "site" && (canRecount(c.source, scene) ||
      matches(scene.place, [c.source]) || matches(c.source, [scene.place]) ||
      (c.source.length >= 4 && scene.situation.includes(c.source.slice(0, 4)))));
    const recentChange = completed && item.kind === "event" && !completed.learned.length && timeline.elapsed - completed.at <= 1440;
    const score = Number(investigate) * 8 + Number(relevant) * 6 + Number(inPlace) * 4 + Number(!!recentChange) * 3 +
      (lookingBack ? (local ? 6 : 2) : 0) +
      Number(matches(scene.place, item.cues)) * 3 + Number(matches(scene.history.slice(-350), item.cues)) + Number(followUp) * 2;
    if (score || (!completed && moment === null)) near.push({ item, score });
  }
  // 按证据强弱选邻近节点，随后把所有因果前置排在子节点前，跨时推进不丢远方到期事项。
  const ordered: OriginalEvent[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    const item = all.get(id);
    if (visited.has(id) || !item) return;
    visited.add(id);
    for (const parent of item.requires) if (!timeline.resolved[parent]) visit(parent);
    ordered.push(item);
  };
  if (state.blocked) visit(state.blocked);
  // 到期的定时事件可能已经超过普通候选上限。先核对同章排在这些节点前的独立变化，
  // 再用剩余位置检索旧事。章节顺序不决定因果，不能据此强行结算。
  const crossed = new Map<string, number>();
  const preceding = new Map<string, OriginalEvent[]>();
  if (jump && due.size && scene.background !== "pause") {
    const pending = new Map<number, OriginalEvent[]>();
    for (const item of original.events) {
      if (timeline.resolved[item.id] || item.kind === "secret") continue;
      if (due.has(item.id)) {
        const earlier = pending.get(item.chapter);
        if (earlier) preceding.set(item.id, earlier);
        pending.delete(item.chapter);
      } else if (!times.has(item.id)) {
        const before = pending.get(item.chapter) ?? [];
        before.push(item);
        pending.set(item.chapter, before);
      }
    }
  }
  for (const id of [...due].sort((a, b) => times.get(a)! - times.get(b)!)) {
    for (const item of preceding.get(id) ?? []) {
      crossed.set(item.id, times.get(id)!);
      visit(item.id);
    }
    visit(id);
  }
  for (const { item } of near.sort((a, b) => b.score - a.score ||
    (timeline.resolved[b.item.id]?.at ?? -1) - (timeline.resolved[a.item.id]?.at ?? -1) || a.item.chapter - b.item.chapter)) {
    if (ordered.length >= 10 && !matches(text, item.cues)) break;
    visit(item.id);
    if (ordered.length >= 16) break;
  }
  return { timeline, jump, due, times, crossed, candidates: ordered, prior: state.elapsed };
}

export interface Disclosure {
  event: string; via: number; from: string; text: string; by: string[]; at: number; approximate: boolean;
}
export interface EventResult {
  timeline: Timeline; disclosures: Disclosure[]; limit: number | null; jump: number | null;
  stop: boolean; forbidden: string[]; origin: number | null;
}
/** 直接报姓名的现场保留说出的全名。仅仅目击某人，不能取得其真实身份。 */
export function evidenceAt(item: OriginalEvent, index: number) {
  const clue = item.clues[index];
  if (!clue) return "";
  if (clue.kind === "site" && /(?:报出|报了|自报|说出).{0,3}(?:姓名|名字|名号)/u.test(clue.text)) {
    const name = item.guard.find(t => t.length >= 2 && ["自称", "名为", "名字是", "姓名为"].some(s => item.outcome.includes(s + t)));
    if (name && !clue.text.includes(name)) return clue.text + " 当事人报出的姓名为" + name + "。";
  }
  return clue.text;
}

/** 引文必须来自本轮。连同分句开头一起检查，避免从“我没有汇报”截出“汇报”。 */
function hasActionEvidence(action: string, decision?: Ruling) {
  const quote = decision?.actionQuote;
  if (!quote || quote.length < 2 || !decision || !["occur", "learn"].includes(decision.decision)) return false;
  const negated = /^(?:我(?:们)?)?\s*(?:暂时|现在|这次|还是|并|先|还|暂|就|也)*\s*(?:没|未|不(?!假思索|顾|由|禁)|拒绝|放弃|打算|如果|假如|要是|是否|要不要)/u;
  for (const part of scanPlayerInput(action)) {
    if (part.kind === "scene" || part.kind === "thought") continue;
    // 分段前的前提仍约束括号内的动作，例如“如果（我去汇报）”。先检查紧邻的引导语。
    const needle = part.marked && quote === action.slice(part.from - 1, part.to + 1) ? part.text : quote;
    if (!part.text.includes(needle)) continue;
    const lead = action.slice(0, part.from).split(/[，,、。！!？?；;\n）)】”」』]/u).at(-1) ?? "";
    if (part.marked && negated.test(lead.trim())) continue;
    for (let start = part.text.indexOf(needle); start >= 0; start = part.text.indexOf(needle, start + 1)) {
      const prefix = part.text.slice(0, start).split(/[，,、。！!？?；;\n]/u).at(-1) ?? "";
      if (!negated.test((prefix + needle).trim())) return true;
    }
  }
  return false;
}

/** 评议模型只有选项权。最终时间、因果、获知渠道和可见文本由程序裁决。 */
export function decideEvents(original: Original, review: EventReview, scene: EventScene, choices: Ruling[]): EventResult {
  const { timeline, jump, due, candidates, prior, times } = review;
  const decisions = new Map(choices.map(d => [d.id, d]));
  const disclosures: Disclosure[] = [];
  // 无准确时刻的前置只记录最迟界限。跨一整段时间时，不能统一盖上醒来那一分钟。
  const latest = new Map([...times, ...review.crossed]);
  for (const item of candidates.slice().reverse()) {
    const end = latest.get(item.id);
    if (end === undefined || end > timeline.elapsed) continue;
    for (const id of item.requires) if (!times.has(id)) latest.set(id, Math.min(latest.get(id) ?? end, end));
  }
  delete timeline.blocked;
  const now = () => timeline.elapsed;
  for (const item of candidates) {
    const decision = decisions.get(item.id);
    let result = timeline.resolved[item.id];
    if (!result) {
      const dependency = item.requires.map(key => timeline.resolved[key]);
      const broken = dependency.some(r => r?.status === "averted");
      if (!broken && dependency.some(r => !r) && decision?.decision !== "avert") continue;
      if (broken || decision?.decision === "avert") {
        timeline.resolved[item.id] = { status: "averted", at: now(), witnesses: [], learned: [] };
        continue;
      }
      if (times.has(item.id) && !due.has(item.id)) continue;
      if (decision?.decision === "choice" && item.intervention) {
        timeline.blocked = item.id;
        timeline.elapsed = Math.max(prior, Math.min(now(), times.get(item.id) ?? prior));
        timeline.paused = Math.min(timeline.elapsed, timeline.paused);
        break;
      }
      if (item.playerAction && !hasActionEvidence(scene.action, decision)) continue;
      if (!due.has(item.id) && decision?.decision !== "occur" && decision?.decision !== "learn") continue;
      const after = Math.max(0, ...dependency.map(parent => parent?.at ?? 0));
      const when = Math.max(after, Math.min(now(), latest.get(item.id) ?? now()));
      result = { status: "settled", at: when, ...(!times.has(item.id) && { approximate: true }),
        witnesses: item.witnesses.filter(n => n !== original.entry.role), learned: [] };
      timeline.resolved[item.id] = result;
    }
    if (!decision || !["learn", "occur", "recount"].includes(decision.decision) || decision.via === null) continue;
    const later = decision.decision === "recount";
    for (const { via, present } of [{ via: decision.via, present: decision.present }, ...decision.also ?? []]) {
      const clue = item.clues[via];
      if (!clue || result.at + clue.delay > now() || result.learned.some(x => x.clue === via)) continue;
      if (clue.kind === "witness" && !result.witnesses.includes(clue.source)) continue;
      if (clue.privateTo && clue.privateTo !== original.entry.role) continue;
      const personal = !!clue.privateTo || /本人|意识|脑海|心声|内心|记忆/u.test(clue.source) || /^仅.{1,12}本人/u.test(clue.text);
      if (later && personal) continue;
      if (later && (clue.kind === "witness" || clue.kind === "site")) {
        const asking = /问|打听|请教|告诉|确认|聊|查证/u.test(scene.action);
        const presentWitness = (name: string) => asking && result!.witnesses.includes(name) &&
          (scene.people.includes(name) || soughtWitness(name, scene));
        // 询问眼前能作证的人，即使已离开发生地也可以听他转述。不能以此索取别人的内心或私密画面。
        const witness = clue.kind === "witness" && presentWitness(clue.source);
        const record = clue.kind === "site" && (canRecount(clue.source, scene) ||
          availableRecord.test(scene.action) && item.clues.some(c => c.kind === "witness" && presentWitness(c.source)));
        if (!witness && !record) continue;
      }
      if (!later && clue.kind === "site" && item.kind !== "secret" && result.at < prior) continue;
      const by = personal ? [] : present.filter(name => scene.people.includes(name) && name !== original.entry.role);
      // 仅认可本条线索能完整支撑的复合称呼。未出现的人名、别的线索才揭开的关键字继续保护。
      const aliases = decision.aliases?.filter(term => term.length >= 4 && item.guard.includes(term) &&
        !item.clues.some(other => other !== clue && other.text.includes(term)) &&
        aliasGroundedInClue(term, clue.text));
      result.learned.push({ clue: via, by, learnedAt: now(), ...(aliases?.length && { aliases }) });
      disclosures.push({ event: item.id, via, from: later && clue.kind === "site" ? "事后查证" : clue.source,
        text: evidenceAt(item, via), by, at: result.at, approximate: !!result.approximate });
    }
  }
  const next = Array.from(times, ([id, time]) => !timeline.resolved[id] && time > now() ? time - now() : Infinity)
    .filter(Number.isFinite);
  const limit = next.length && scene.background !== "pause" ? Math.min(...next) : null;
  const forbidden = hiddenTerms(original, timeline, (scene.publicHistory ?? scene.history) + "\n" + scene.situation);
  return { timeline, disclosures, limit, jump: timeline.blocked ? now() - prior : jump, stop: !!timeline.blocked, forbidden,
    origin: original.startMinute ?? timeline.origin ?? null };
}

/** 仅当别名所有字符都可由本条已获线索中长度>=2的连续片段覆盖时，才视作有据合称（防止共享两字解锁未知秘密）。 */
export function aliasGroundedInClue(term: string, clueText: string): boolean {
  const covered = new Array<boolean>(term.length).fill(false);
  for (let i = 0; i < term.length; i++) {
    for (let j = i + 2; j <= term.length; j++) {
      if (clueText.includes(term.slice(i, j))) {
        for (let k = i; k < j; k++) covered[k] = true;
      }
    }
  }
  return covered.every(Boolean);
}

const localDenialOrQuestion = /[?？]|没听说|没听过|没听见过|不知道|不清楚|不知|并非|不是|不对|否认|摇头|没见过|毫无头绪|无从|未曾|哪来的|什么叫/u;
const playerGuessAttribution = /(?:玩家|你|来客|主角)[^，,；;。！？!?\n]{0,16}(?:试探|问起|提到|说出|报出|猜测|猜(?!(?:对|中)))/u;
const playerSubjectSentence = /^[“「『"\s]*(?:玩家|你|来客|主角)/u;
const tentativePlayerUtterance = /(?:试探(?:着|地)?(?:问|报出|说出|提起|提到)|(?:低声|小声)?报出[“「『"]|问起[“「『"])/u;
const directSecretAssertion = /(?:就是|正是|暗号是|真相是|答案是|没错|确实|的确|猜对了|答对了|说中了)/u;

/** 判定受保护词在某一局部分句中是否仅属于疑问、否认或转述玩家试探（而非被公开揭示）。 */
export function clauseIsUnrevealedEcho(clause: string, sentencePrefix = ""): boolean {
  // 同一分句若直接做出肯定陈述（如“守卫摇头道：‘暗号是白石。’”或“你猜对了”），除非整句为反问，否则绝不因旁白中的“摇头”等词豁免。
  if (directSecretAssertion.test(clause) && !/[?？]/u.test(clause)) return false;
  if (localDenialOrQuestion.test(clause)) {
    // 若同一分句先否认别物再肯定目标，仍不得算作安全复述。
    if (/不是[^，,；;。！？!?\n]{1,10}(?:而是|才是)/u.test(clause)) return false;
    return true;
  }
  if (playerGuessAttribution.test(clause)) return true;
  // 若整句主语明确是玩家且前文未切到他者，后一分句叙述“试探地报出‘某词’”同样属于转述玩家试探。
  if (
    sentencePrefix &&
    playerSubjectSentence.test(sentencePrefix) &&
    !/[：:“「『"]|守卫|对方|他|她/u.test(sentencePrefix) &&
    tentativePlayerUtterance.test(clause)
  ) {
    return true;
  }
  return false;
}

/** 仅当词语在非疑问、非局部分句否认/试探转述的陈述分句中出现时，才视作公开文本已揭示该词。 */
export function termRevealedInText(text: string, term: string): boolean {
  if (!text.includes(term)) return false;
  for (const sentence of text.split(/(?<=[。！？!?\n])/u)) {
    if (!sentence.includes(term)) continue;
    let prefix = "";
    for (const clause of sentence.split(/(?<=[，,；;])/u)) {
      if (clause.includes(term) && !clauseIsUnrevealedEcho(clause, prefix)) return true;
      prefix += clause;
    }
  }
  return false;
}

/** 已亲见的“灯塔位于南港”可写作“南港灯塔”。仅认完整地点陈述，不从来源名称或零散词猜测。 */
export function learnedSiteName(item: OriginalEvent, index: number): string | undefined {
  const clue = item.clues[index];
  if (clue?.kind !== "site" || clue.privateTo) return;
  const match = /^(\p{Script=Han}{2,})(?:位于|在)(\p{Script=Han}{2,})(?:[。；\n]|$)/u.exec(clue.text);
  if (!match) return;
  const name = match[2]! + match[1]!;
  if (clue.source.endsWith(name) && item.guard.includes(name) &&
      !item.clues.some(other => other !== clue && other.text.includes(name))) return name;
}

export function hiddenTerms(original: Original, timeline: Timeline, visible: string) {
  const aliases = new Set<string>();
  const evidence: string[] = [];
  for (const item of original.events) {
    for (const row of timeline.resolved[item.id]?.learned ?? []) {
      evidence.push(evidenceAt(item, row.clue));
      for (const term of row.aliases ?? []) aliases.add(term);
      const name = learnedSiteName(item, row.clue);
      if (name) aliases.add(name);
    }
  }
  const learnedKnown = evidence.join("\n");
  return [...new Set(original.events.flatMap(e => e.guard.filter(token =>
    token.length >= 2 && !learnedKnown.includes(token) && !aliases.has(token) && !termRevealedInText(visible, token))))];
}

export function timeLabel(result: EventResult, at = result.timeline.elapsed) {
  if (result.origin === null) return "";
  const time = (result.origin + at) % 1440;
  return Math.floor(time / 60) + "时" + String(time % 60).padStart(2, "0") + "分";
}
export function finishTimeline(result: EventResult, minutes: number | undefined, scene: EventScene, clock?: string) {
  const state = result.timeline;
  // 某些模型只在场记的 clock 字段正确报时，兼容未提供相对分钟的回复。
  const reported = clock && clockAt(clock);
  if (result.jump === null && reported && result.origin !== null && !minutes) {
    const inferred = (reported.time - (result.origin + state.elapsed) % 1440 + 1440) % 1440;
    if (inferred <= 120) minutes = inferred;
  }
  if (!result.stop && result.jump === null && minutes) {
    if (result.limit !== null && minutes > result.limit) {
      throw new AppError(409, "STORY_TIME_OVERRUN", "续写跨过了需要单独处理的时间点，原稿已保留。请缩短推进时间。");
    }
    state.elapsed += minutes;
    if (scene.background === "pause") state.paused += minutes;
  }
  return state;
}
