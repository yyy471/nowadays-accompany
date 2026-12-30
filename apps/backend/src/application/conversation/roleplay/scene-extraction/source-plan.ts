import type { DiagnosticField, SceneChange, SceneExtractionInput } from "./contract.js";

export const SOURCE_WINDOW = 8192;
interface Range { source: string; start: number; end: number }
export interface ExtractionSourcePlan {
  readonly sources: ReadonlyMap<string, string>;
  readonly windows: readonly (Range & { id: string })[];
  readonly omitted: readonly Range[];
  readonly clipped: boolean;
}

const correction = /改口|反口|反悔|撤[回销掉]|作废|作罢|不对|取消|更正|说错|算了|不算数|并非|其实没|拒绝|不同意|不答应|不行|不再|改[成为到]|否认/u;
const departMove = /[跑逃冲奔飞溜跨迈钻踏跳爬绕踱退赶驶穿拐闪转挪滑躲闯遁折]了?[出入进回到离向去]|离开|离去|走了|走出|走进|走到|走回|来到|进入|到达|抵达|回到|转移到|前往|换场|转场|搬[到离]|去了|改去|换[去到位座]|移(?:动)?[至到向]|挪[至到向]|转[至到向]|[上下]了?(?:一辆)?(?:车|船|飞机)|[赶奔]赴|启程|动身|折返|迁往|离席|换乘/u;
const stationary = /身处|位于|置身|出现在|[坐站靠躺蹲停留待]在|到了|已经在|现(?:在|已)在|留在/u;
const move = new RegExp(departMove.source + "|" + stationary.source, "u");
const transfer = /[扔丢抛投甩摔掷弃送藏塞放落掉遗交寄][了进入到给掉去开出下回在失弃向往还]|转交|转赠|转让|遗失|丢失|不见了|失去|不再持有|脱手|滑落|掉落|落入|扔|抛弃|递给|交给|交还|递还|归还|还给|退还|返还|放下|放回|放在|搁下|收起|松开|脱下|拿回|接过|取回|交接|拿起|拾起|捡起|取走|交由|递出|脱离|夺走|放到|放进|失手|坠入/u;
const itemLoss = /[扔丢抛投甩摔掷弃送藏塞放落掉遗交寄][了进入到给掉去开出下回在失弃向往还]|转交|转赠|转让|遗失|丢失|弄丢|不见了?|失去|不再持有|脱手|滑落|掉落|落入|沉[入进到]|没入|坠[入落进]|滚[落入进掉]|摔[碎烂破落掉]|扔|抛弃|递给|交给|交还|递还|归还|还给|退还|返还|放下|放回|放在|搁下|收起|松开|松了?手|手一松|一松手|脱下|交出|交由|递出|脱离|夺走|夺去|抢走|拿走|带走|收走|冲走|吹走|飘走|放到|放进|失手|断[了掉]|碎[了掉]|毁[了掉]|烧[掉毁]|不在手|空手|塞回|手里(?:已)?没|两手空空|没[有]?握着|没[有]?拿着|并未拿着|并未握着/u;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const benignSpeech = /^(?:她|他|我|你)?(?:微笑|点头|点点头|眨眼|轻声说|问道|说了句|笑了笑|笑着|轻笑)/u;

function valuePattern(value: string, items: boolean) {
  const parts = [escapeRegExp(value)];
  if (items && value.length >= 3) {
    const tail = value.slice(-2);
    if (/^[\p{Script=Han}\p{L}]{2}$/u.test(tail) && !/^(?:东西|物品|物件|地方|这里|那里|里面|外面)$/u.test(tail)) {
      parts.push(escapeRegExp(tail));
    }
  }
  return "(?:" + parts.join("|") + ")";
}

function refersToValue(clause: string, value: string | undefined, items: boolean) {
  if (!value) return false;
  if (clause.includes(value)) return true;
  if (items && value.length >= 3) {
    const tail = value.slice(-2);
    if (/^[\p{Script=Han}\p{L}]{2}$/u.test(tail) && !/^(?:东西|物品|物件|地方|这里|那里|里面|外面)$/u.test(tail)) {
      return clause.includes(tail);
    }
  }
  return false;
}

const itemSlip = /(?:从.{0,6}(?:手里|手中|指间|掌心|怀里|身上|口袋|包里)|^[^她他我你]{1,8})(?:滑|掉|落|滚|飞|坠)[入进出落下掉]/u;

function staysAtPlace(clause: string, value: string | undefined) {
  if (!value || correction.test(clause) || departMove.test(clause) || /不在|没去|并未去|不是/u.test(clause)) return undefined;
  const pattern = new RegExp("(?:仍|还|依然)?(?:身处|位于|置身|出现在|[坐站靠躺蹲停留待]在|已经在|现(?:在|已)在|留在)" +
    escapeRegExp(value) + "(?:里|内|中|旁|边)?(?![外对])", "u");
  const match = pattern.exec(clause);
  if (!match) return undefined;
  return (clause.slice(0, match.index) + clause.slice(match.index + match[0].length)).trim();
}

function keepsHolding(clause: string, value: string | undefined) {
  if (!value || correction.test(clause) || transfer.test(clause) || itemLoss.test(clause)) return undefined;
  const pattern = new RegExp("(?:仍|还|一直|紧紧|手里|手中)?(?:拿|握|捧|拎|带|抱|抓|攥|提|背|捏|揣|端|举|扛|夹)着" +
    valuePattern(value, true), "u");
  const match = pattern.exec(clause);
  if (!match) return undefined;
  return (clause.slice(0, match.index) + clause.slice(match.index + match[0].length)).trim();
}
const relation = /约[好定]|说定|以后|今后|往后|每次|先问|不得|不许|只供|答应|同意|没问题|记住了|保证|一言为定|[“「](?:行|好|可以)[，。！]/u;
const change = /身处|位于|站在|坐在|停在|握着|拿着|拿起|捧着|穿上|换上|放进|推开|拉住|扶住|抬手|进来|出现|到场|此时|已经|现在|天气|下雨|天色|早晨|傍晚|晚上|[点时]半|[午夜晨]|神色|眼眶|语气/u;

function priority(text: string, anchor: boolean, tail: boolean) {
  // “交还”等词只有靠近轮末才置顶。长篇中间反复出现的普通动作不能挤掉开场和完整回应。
  const reversal = correction.test(text) || transfer.test(text) || move.test(text);
  if (tail && (reversal || /不|没|未|别/u.test(text))) return 0;
  if (anchor) return 1;
  if (relation.test(text)) return 2;
  return reversal || change.test(text) ? 3 : 4;
}

/** 以原件 UTF-16 坐标切句。长无标点段再分块，不能切开代理对。 */
function candidates(source: string, text: string, tailSize: number) {
  const result: (Range & { rank: number })[] = [];
  let start = 0;
  let located = false;
  const add = (until: number) => {
    while (start < until) {
      let end = Math.min(start + 384, until);
      if (end < until && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
      const piece = text.slice(start, end);
      const premise = !located && (move.test(piece) || change.test(piece) || transfer.test(piece));
      located ||= premise;
      const rank = priority(piece, !start || premise || end === text.length, end > text.length - tailSize);
      result.push({ source, start, end, rank });
      start = end;
    }
  };
  // 紧邻的短句成组投递，保留动作主语、回应及限定，也限制高密度短句的窗口元数据。
  for (const match of text.matchAll(/[。！？!?；;\n]+[”」』’"）)*]*/gu)) {
    const end = match.index + match[0].length;
    if (end - start >= 80 || end === text.length) add(end);
  }
  add(text.length);
  return result;
}

/** 只决定投递范围。连续区间合并，非连续区间始终独立序列化，绝不加省略号后拼成一段。 */
export function planSourceWindows(sources: ReadonlyMap<string, string>, limit = SOURCE_WINDOW): ExtractionSourcePlan {
  const ordered = [...sources.keys()];
  const total = [...sources.values()].reduce((sum, text) => sum + text.length, 0);
  const windows: (Range & { id: string })[] = [];
  const omitted: Range[] = [];
  if (total <= limit) {
    for (const [source, text] of sources) windows.push({ source, start: 0, end: text.length, id: "W" + (windows.length + 1) });
    return { sources, windows, omitted, clipped: false };
  }
  // 只提升最后一条来信和正式回复的尾段，各占目标的一小部分。其他原件照常参与定位和全文核验。
  const lastUser = ordered.filter(id => id !== "R1").at(-1);
  const tailSize = Math.min(1024, Math.floor(limit / 8));
  const pieces = [...sources].flatMap(([id, text]) =>
    candidates(id, text, id === "R1" || id === lastUser ? tailSize : 0));
  // 同级先保留轮末事实和最后的用户提议。首次定位在各原件内单独提权。
  const ranked = [...pieces].reverse().sort((a, b) => a.rank - b.rank);
  const selected = new Set<Range>();
  let remaining = limit;
  for (const item of ranked) {
    if (item.end - item.start > remaining) continue;
    selected.add(item);
    remaining -= item.end - item.start;
    if (!remaining) break;
  }
  for (const { source, start, end } of pieces.filter(p => selected.has(p))) {
    const last = windows.at(-1);
    if (last?.source === source && last.end === start) last.end = end;
    else windows.push({ id: "W" + (windows.length + 1), source, start, end });
  }
  for (const source of ordered) {
    let start = 0;
    for (const w of windows) {
      if (source !== w.source) continue;
      if (w.start > start) omitted.push({ source, start, end: w.start });
      start = w.end;
    }
    const end = sources.get(source)!.length;
    if (start < end) omitted.push({ source, start, end });
  }
  return { sources, windows, omitted, clipped: true };
}

export function sentSources(plan: ExtractionSourcePlan) {
  if (!plan.clipped) return Object.fromEntries(plan.sources);
  const sources: Record<string, { id: string; text: string }[]> = {};
  for (const { id, source, start, end } of plan.windows) {
    (sources[source] ??= []).push({ id, text: plan.sources.get(source)!.slice(start, end) });
  }
  return sources;
}

/** 同一来源的引文必须在完整原件中唯一，并完整落在一段实际投递的连续区间中。 */
export function sentQuote(plan: ExtractionSourcePlan, source: string, quote: string) {
  const text = plan.sources.get(source);
  if (!text || !quote) return false;
  const start = text.indexOf(quote);
  return start >= 0 && text.indexOf(quote, start + 1) < 0 &&
    plan.windows.some(w => w.source === source && w.start <= start && w.end >= start + quote.length);
}

function atRisk(field: DiagnosticField, text: string, value?: string) {
  if (correction.test(text)) return true;
  switch (field) {
    case "location": case "subLocation":
      if (staysAtPlace(text, value) !== undefined) return false;
      if (itemSlip.test(text) && !/^(?:她|他|我|你)/u.test(text)) return false;
      return move.test(text) || /不在|没去|并未去|重新落座/u.test(text);
    case "position": case "spatialRelations":
    case "npcArrive": case "npcLeave": return move.test(text) || /不在|没去|并未去|重新落座/u.test(text);
    case "holding": case "release": return transfer.test(text) || itemLoss.test(text);
    case "action": return /收回|松手|停下|停止|抽回|放开|结束|放下|移开/u.test(text) || move.test(text);
    case "attire": case "clothing": case "appearance": return /换[上下回掉成了]|穿[上回着]|脱[掉下了]|换装|戴[上着]|摘[下掉]|剪短|变成/u.test(text);
    case "fixedAppearance": case "note": return change.test(text) || move.test(text) || transfer.test(text) || /消失|破碎|拆除|移走|不见|变[了成]/u.test(text);
    case "mood": case "tone": return /神色|眼眶|语气|脸色|表情|笑容|哭|生气/u.test(text);
    case "weather": return /天气|转晴|放晴|[雨雪雷雹霜雾阴晴]|乌云|云散|起风|风停/u.test(text);
    case "lightingAndEnv": return /天色|光线|照明|亮[了起]|暗[了下]|熄灭|灯[火光亮灭]|开灯|关灯|漆黑|日[出落]|天亮|黄昏/u.test(text);
    case "storyTime": return /天色|天亮|黄昏|次日|隔天|[点时]半|[午夜晨]|[零一二三四五六七八九十两\d]+(?:点|时|分|天后|年后)|翌日|第二天|周[一二三四五六日天]/u.test(text);
    case "goal": return /完成|做完|中止|暂停|不做|不想|没做|放弃|改主意|不用了/u.test(text);
    case "relationshipDynamics": return /不算|不愿|没答应|但[是我]|例外|除非|作罢|不守约/u.test(text);
    default: return false;
  }
}

type Proof = Pick<SceneChange, "source" | "quote"> & Partial<Pick<SceneChange, "value" | "name">>;

// 引文只是取证窗口。核验从值的末端开始，连同同一引文内的后半句、未投递区间和后续原件一起检查。
// 对不认识的谓词，若主体或物件再次参与变化，不能以“未命中反义词”推定原状态仍然成立。
export function windowEvidence(plan: ExtractionSourcePlan, field: DiagnosticField,
  { source, quote, value, name }: Proof, input: SceneExtractionInput) {
  if (!sentQuote(plan, source, quote)) return false;
  if (!plan.clipped) return true;
  const end = value && quote.includes(value) ? quote.indexOf(value) + value.length : quote.length;
  const actor = name || (source === "R1" ? input.roleName : input.scene.present.find(p => p.kind === "protagonist")?.name);
  const personal = /^(?:location|subLocation|position|spatialRelations|holding|release|action|mood|attire|npcArrive|npcLeave|clothing|appearance)$/u.test(field);
  const items = field === "holding" || field === "release";
  let after = false;
  for (const [id, text] of plan.sources) {
    if (id === source) after = true;
    if (!after) continue;
    const tail = id === source ? text.slice(text.indexOf(quote) + end) : text;
    for (const part of tail.split(/[，,。！？!?；;\n*]+|而是|转而|但是|随后|接着|然后|随即/u)) {
      const clause = part.trim().replace(/^[“「『"‘]+/u, "").replace(/^(?:转眼|后来|最后|可是|而|又|却|再|此时|如今)+/u, "");
      if (!clause) continue;
      // “没有离开”不推翻抵达，但“没有停留，转而去了码头”必须继续核对后续动作。
      const predicate = actor && clause.startsWith(actor) ? clause.slice(actor.length) : clause.replace(/^(?:她|他|我|你)/u, "");
      const negated = /^(?:并没有|没有|并未|尚未|从未|还没|并不打算)(.+)$/u.exec(predicate)?.[1];
      if (negated) {
        const action = value && negated.endsWith(value) ? negated.slice(0, -value.length) : negated;
        if ((field === "location" || field === "subLocation") && /^(?:离开|跑出|走出|逃出)(?:这里|那里)?$/u.test(action)) continue;
        if (field === "holding") {
          const itemPat = value ? valuePattern(value, true) : "";
          const disposed = new RegExp("^(?:把|将)?(?:" + (itemPat ? itemPat + "|" : "") + "它)?(?:放下|扔掉?|扔[进入到][^，。！？]{0,8}|丢掉?|抛弃|交还|递给[^，。！？]{0,8}|递出|转交[^，。！？]{0,8}|放回[^，。！？]{0,8}|搁下)它?$", "u");
          if (/^(?:放下|扔掉|交还|递给|转交)它?$/u.test(action) || disposed.test(negated)) continue;
        }
      }
      const refers = refersToValue(clause, value, items);
      const named = !!actor && clause.includes(actor);
      const other = !named && !refers && !/[他她我你]/u.test(clause) &&
        input.scene.characterProfiles.some(p => p.name !== actor && clause.startsWith(p.name));
      if (personal && other) continue;
      if (atRisk(field, clause, value)) return false;
      if (!personal) {
        if (refers && /改|变|失|撤|取代|代替|清空|移走|消散|没|不|无|结束|停|取消|作废/u.test(clause)) return false;
        continue;
      }
      // 原地确认地点后伴随独立的物品处理，或持续持物并伴随独立移动，不互相否决另一字段。
      if (field === "location" || field === "subLocation") {
        const rest = staysAtPlace(clause, value);
        if (rest !== undefined) {
          const bare = actor && rest.startsWith(actor) ? rest.slice(actor.length).trim() : rest.replace(/^(?:她|他|我|你)/u, "").trim();
          if (!bare || ((transfer.test(bare) || itemLoss.test(bare)) && !move.test(bare)) || benignSpeech.test(rest)) continue;
        }
      }
      if (field === "holding") {
        const rest = keepsHolding(clause, value);
        if (rest !== undefined && !refersToValue(rest, value, true)) {
          const bare = actor && rest.startsWith(actor) ? rest.slice(actor.length).trim() : rest.replace(/^(?:她|他|我|你)/u, "").trim();
          if (!bare || (move.test(bare) && !transfer.test(bare) && !itemLoss.test(bare)) || benignSpeech.test(rest)) continue;
        }
      }
      const subject = named || /[她他我你]|^(?:自己|两人|二人|双方|一行人|众人|大家|此人|对方)/u.test(clause);
      if (!subject && !refers && !/^(?:把|将|转身|动身|起身|改道|重新|不料|竟然|突然)/u.test(clause)) continue;
      // 可独立确定的其他字段不否决本字段，例如抵达后拿起物件，或持物后换了位置。
      if (!refers && field !== "action" && (items && move.test(clause) && !transfer.test(clause) && !itemLoss.test(clause) ||
          !items && ((transfer.test(clause) || itemLoss.test(clause)) && !move.test(clause) ||
            itemSlip.test(clause) && !/^(?:她|他|我|你)/u.test(clause)) ||
          benignSpeech.test(clause))) continue;
      if (refers || /[把将被]|[了着过]|终于|已[经然]?|改|换|转|去|来|往|进|出|离|至|到|在|跑|逃|扔|丢|失|给|交|递|落|放|收|松|拿|握|变|不见/u.test(clause) ||
          subject && clause.length > 2) return false;
    }
  }
  return true;
}

export function omittedRisks(plan: ExtractionSourcePlan, fields: readonly DiagnosticField[]) {
  const risks = new Set<DiagnosticField>();
  for (const { source, start, end } of plan.omitted) {
    const text = plan.sources.get(source)!.slice(start, end);
    for (const field of fields) if (atRisk(field, text)) risks.add(field);
  }
  return risks;
}
