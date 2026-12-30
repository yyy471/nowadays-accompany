import { roomDateJump, scanPlayerInput, statedRoomTime } from "./player-input.js";
import { extractRoomFacts, factText, roomActionText, roomFactSegments, type FactOperation } from "./room-knowledge.js";
import { sourceOf } from "./room-behavior.js";
import type { FactSource, RoomTurn } from "./room-turn.js";

interface Origin {
  key: string;
  actor: string;
  seq: number;
  excerpt: string;
  ref: FactSource;
  day: string;
  validity: "current" | "expired" | "conditional" | "verify" | "terminal";
}
export interface PlanFact extends Origin {
  domain: "plan";
  state: FactOperation | "responsibility";
  reply?: string;
  replyRevision?: number;
  recipients?: string[];
  acceptedBy?: string[];
}
export interface ItemFact extends Origin {
  domain: "item";
  state: "placed" | "offered" | "held" | "returned";
}
export interface JourneyFact extends Origin {
  domain: "journey";
  state: "preparing" | "departed" | "arrived" | "split" | "reunited" | "day";
}
export type ContinuityFact = PlanFact | ItemFact | JourneyFact;
export type SummaryCoverage = {
  roleId: string; scopeKey: string; through: number; summary: string; witnessIds: string[]; epoch: number; sourceHash: string;
};

const invalid = /取消|拒绝|不去|不答应|改(?:口|约|为|到|成)|作废|更正|不对|撤回|别再|不参加|延期/;
const item = /雨伞|折叠伞|伞|车票|门票|票据|行李箱|行李|背包|书包|钱包|手机|钥匙|相机|外套|帽子|围巾|水杯|杯子|水瓶|地图|信封|证件|护照|药箱|袋子|手提包|扇子|手套|充电宝|登机牌|雨衣|箱子|笔记本|书本|盒子|花束|蛋糕/;
const placing = /放(?:了?[在进到下回入]|好)|塞进|藏在|寄存|搁在|挂在|存进|留在|摆在/;
const moving = /拿(?:起|走|回|着)|取(?:走|回|出)|接(?:过|住)|收起|捡起|带走|握住|拎起|拎着|提着|背着/;
const uncertain = /听说|据说|好像|转述|说过|假如|如果|可能|大概|也许|要是|想象|似乎|[?？]|没(?:有)?(?:拿|放|接|走|到|出发)|还没|并未|不要|别把/;
const intention = /正要|准备|打算|计划|想要|想去|将要|就要|要去|明天|待会|等会|稍后/;
const deniedAction = /没有|没能|没把|没将|未曾|尚未|还未|仍未|暂未|从未|未把|未将|不把|不将|不肯|不愿|不想|不准|不许|不打算|不曾|并非|并不|不能|不会|不再?(?:拿|取|放|收|接|递|走|带|捡|拎)|没.{0,18}(?:拿|取|放|收|接|递|走|带|捡|拎)/u;
const hypotheticalAction = /假设|倘若|若是|若我|万一|除非|的话|本来想|想把|要把|将会|想(?:拿|取|放|带|接)|会把|将把|稍等|等下/u;
const otherAction = /^(?:他|她|它|有人|对面|那人|同伴|朋友|路人|对方|小\p{Script=Han}把)|(?:被|由|让|请|看着|看见|看到|听见).{0,15}(?:拿|放|取|接|收|递|出发|到达)/u;
const route = /集合|抵达|到达|出发|动身|会合|汇合|分开|分头|走向|走进|离开|准备去/;
const duty = /我(?:来|负责|承担|包办|去买)|交给我|由我/;
const agreement = /约好|约定|说定|一起|提议|要不要|几点|见面|碰面|商量|确认/;

export function continuityPriority(text: string) {
  return invalid.test(text) ? 0 : item.test(text) || moving.test(text) || placing.test(text) ? 1 :
    agreement.test(text) ? 2 : duty.test(text) ? 3 : route.test(text) ? 4 : 5;
}

function dayOf(t: RoomTurn) {
  const story = (t.afterLedger ?? t.before?.ledger)?.timeAndScene;
  return (story?.clockMode === "story" ? story.storyTime : "") || t.createdAt.slice(0,10);
}

/** 只从已发表的本人动作取物理变更。台词、手机、递出意向不能替接收者签收。 */
export function continuityFacts(t: RoomTurn): ContinuityFact[] {
  if (t.deleted || t.mobile || t.kind === "narrator" || t.status !== "completed") return [];
  const facts: ContinuityFact[] = [];
  const actor = t.speakerRoleId ?? "player";
  const origin = (excerpt: string, ordinal: number, key: string): Origin =>
    ({ actor, key, seq:t.seq, excerpt:excerpt.slice(0,140), ref:sourceOf(t,ordinal), day:dayOf(t), validity:"current" });
  const day = t.kind === "user" && t.channel !== "phone" && statedRoomTime(t.content);
  if (day && /周|星期|礼拜|[年月日天]|翌|隔|次|过了/.test(day))
    facts.push({...origin(day,0,"day"), domain:"journey", state:"day"});
  for (const [ordinal, event] of extractRoomFacts(t).entries()) {
    if (event.kind !== "arrangement") continue;
    const text = factText(event,t);
    if (/替.{0,8}(?:答应|同意|确认)|他说|她说|据说|听说/.test(text)) continue;
    // 单人说“约好了”只能证明本人的表态，逐一见证受邀者答复后再提升为共同约定。
    const state = event.operation === "agreed" ? "proposed" : event.operation;
    facts.push({ ...origin(text,event.sources[0]!.ordinal,[t.turnId,t.revision,ordinal].join("/")), domain:"plan", state,
      ...(["cancelled","declined","withdrawn","fulfilled","superseded"].includes(state) && { validity:"terminal" as const }),
      recipients:[...new Set(t.addressedTo)],
      ...(t.replyToTurnId && {reply:t.replyToTurnId,replyRevision:t.replyToRevision ?? 1}) });
  }
  const units = t.kind === "user" ? scanPlayerInput(t.content).map(p => ({text:p.text, action:p.kind === "action", start:p.from})) :
    roomFactSegments(t).map(s => ({text:s.otherSpeaker ? "" : s.text, action:s.kind === "narration", start:s.startOffset}));
  let actions: string | undefined;
  for (const [i,unit] of units.entries()) {
    const start = unit.start ?? t.content.indexOf(unit.text);
    if (start < 0 || !t.content.startsWith(unit.text, start)) continue;
    const evidence = unit.action ? (actions ??= roomActionText(t.content)).slice(start, start + unit.text.length) : unit.text;
    for (const match of evidence.matchAll(/[^。！!；;？?\n]+[。！!；;？?\n]*/gu)) {
      const text = match[0];
      if (!text.trim() || uncertain.test(text)) continue;
      if (!unit.action && duty.test(text) && !/替.{0,10}(?:决定|承诺|同意|答应)/.test(text))
        facts.push({ ...origin(text,i,"duty:"+actor+":"+t.turnId),domain:"plan",state:"responsibility" });
      if (t.channel === "phone" || !unit.action) continue;
      // 不能借演员叙述他人动作改变他人的持物。
      const clause = text.trim().replace(/^[（(*\s]+/u,"");
      if (t.kind === "user" && !/^我(?!们)/.test(clause) ||
          /[，,](?:他|她|玩家|对方|你|大家)|(?:看见|看到|望着|目送|让|等着|请).{0,8}(?:拿|接|放|递|出发|到达)/.test(clause) ||
          t.before?.cast?.some(s => s.roleId !== actor && (clause.startsWith(s.name) || clause.includes("，"+s.name) || clause.includes(","+s.name))) ||
          /^(?:玩家|他人|别人|对方|大家|他们|她们|你)/.test(clause)) continue;
      const ownAction = t.kind === "role" && t.name && clause.startsWith(t.name) ? clause.slice(t.name.length).trimStart() : clause;
      if (deniedAction.test(clause) || hypotheticalAction.test(clause) || otherAction.test(ownAction)) continue;
      const excerpt = unit.text.slice(match.index, match.index + text.length).trim().replace(/^[（(*\s]+/u,"");
      const planned = intention.test(clause);
      const key = item.exec(clause)?.[0] ?? /把(?:一[本只个把张件袋])?([\p{Script=Han}]{1,8}?)(?:放在|放进|拿走|搁在|递向|拿起|交给)/u.exec(clause)?.[1] ??
        /(?:拿起|拿着|拎起|拎着|提着|背着|放下|搁下|把|将)(?:了)?(?:手里的)?(包)(?!子|装|含|裹|厢)/u.exec(clause)?.[1];
      if (key && !planned) {
        const state = /递向|递给|递出|递到|交给|伸向/.test(clause) ? "offered" :
          placing.test(clause) ? "placed" : moving.test(clause) ? "held" : /归还|还回/.test(clause) ? "returned" : undefined;
        if (state) facts.push({ ...origin(excerpt,i,key === "伞" ? "雨伞" : key),domain:"item",state });
      }
      if (!route.test(clause)) continue;
      const state = planned ? "preparing" : /会合|汇合/.test(clause) ? "reunited" : /分开|分头/.test(clause) ? "split" :
        /抵达|到达|走进/.test(clause) ? "arrived" : /出发|动身|离开/.test(clause) ? "departed" : undefined;
      if (state) facts.push({ ...origin(excerpt,i,actor),domain:"journey",state });
    }
  }
  return facts;
}

/** 先按当前见证范围选原件，再归并。递向保留上一个持有人，取消保留终态。 */
export function foldContinuity(facts: Iterable<ContinuityFact>, today = "") {
  const current = new Map<string,ContinuityFact>();
  const crossDay = (jump = false) => {
    for (const fact of current.values()) {
      if (fact.validity === "terminal" || fact.validity === "expired") continue;
      if (fact.domain === "item") fact.validity = "verify";
      else if (fact.domain === "journey") fact.validity = "expired";
      else fact.validity = jump || fact.validity === "conditional" ? "expired" :
        /明天|次日|明早|翌日/.test(fact.excerpt) ? "conditional" : "expired";
    }
  };
  let lastDay = "", lastStoryTime = "";
  const weekday = (s:string) => /(?:下下?|上上?|这|本)?(?:周|星期|礼拜)[一二三四五六日天]/.exec(s)?.[0];
  const dateChanged = (day:string) => {
    if (day && lastDay && day !== lastDay) crossDay(Date.parse(day)-Date.parse(lastDay) !== 86_400_000);
    if (day) lastDay = day;
  };
  for (const original of facts) {
    const fact = {...original};
    const day = /^\d{4}-\d\d-\d\d/.exec(fact.day)?.[0] ?? "";
    if (fact.domain === "journey" && fact.state === "day") {
      const jump = roomDateJump(fact.excerpt,lastStoryTime);
      const same = weekday(fact.excerpt) && weekday(fact.excerpt) === weekday(lastStoryTime);
      if (current.size && (jump || !same || /次日|翌日|隔天|第二天/.test(fact.excerpt))) crossDay(jump);
      lastStoryTime = fact.excerpt;
      lastDay = day;
      continue;
    }
    dateChanged(day);
    let key = fact.domain + ":" + fact.key;
    if (fact.domain === "item") {
      if (fact.state === "offered") key += ":offer";
      else current.delete(key+":offer");
    }
    if (fact.domain === "plan" && (fact.validity === "terminal" || fact.state === "accepted")) {
      const prior = [...current.values()].filter((f): f is PlanFact => f.domain === "plan" &&
        f.validity !== "expired" && f.validity !== "terminal" && f.state !== "responsibility" &&
        (f.actor === fact.actor || !f.recipients?.length || f.recipients.includes(fact.actor)));
      const matching = prior.filter(f => f.ref.turnId === fact.reply && f.ref.revision === fact.replyRevision);
      const explicit = matching.length === 1 ? matching[0] : undefined;
      if (fact.state === "accepted") {
        if (!explicit || explicit.actor === fact.actor || !explicit.recipients?.includes(fact.actor)) continue;
        const acceptedBy = [...new Set([...(explicit.acceptedBy ?? []),fact.actor])];
        const state = explicit.recipients.every(id => acceptedBy.includes(id)) ? "agreed" : "accepted";
        current.set("plan:"+explicit.key,{ ...explicit,acceptedBy,state });
        continue;
      }
      const linked = explicit ?? (!fact.reply && prior.length === 1 ? prior[0] : undefined);
      if (linked && (fact.state !== "withdrawn" || fact.actor === linked.actor)) key = "plan:"+linked.key;
    }
    current.set(key,fact);
  }
  if (today) dateChanged(today.slice(0,10));
  return [...current.values()].filter(f => f.validity !== "expired");
}
