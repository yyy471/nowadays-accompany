import { sharedWith } from "./experience-visibility.js";
import { quoteSpanAt } from "./dialogue-markup.js";
import { legacySpeakerCorrections, ROOM_SPEECH_MARKER } from "./message-segments.js";
import { observationHash, publishedForHistory, roomSourceHash } from "./room-observation.js";
export type { DisclosureProof, FactSource } from "./room-turn.js";
import type { RoomTurn, FactSource } from "./room-turn.js";

export type FactOperation = "proposed" | "agreed" | "accepted" | "declined" | "withdrawn" | "cancelled" |
  "superseded" | "in_progress" | "fulfilled" | "reported" | "observed" | "uncertain";
export type PrivateJudgement = "do_not_reaffirm" | "do_not_reoffer" | "verify_before_acting" |
  "avoid_assuming_shared" | "keep_distance" | "defer_private_followup" | "no_public_explanation";

export interface RoomFactEvent {
  eventId: string;
  factKey: string;
  kind: "arrangement" | "object" | "movement" | "report" | "boundary";
  operation: FactOperation;
  actorId: string;
  seq: number;
  span: [number, number];
  modality: "direct" | "reported" | "interrupted";
  sources: FactSource[];
  previousEventId?: string;
}
export interface PersonalKnowledgeFrame {
  kind: "personal";
  roleId: string;
  history: readonly RoomTurn[];
  facts: readonly RoomFactEvent[];
}
export interface PublicDisclosureFrame {
  kind: "public";
  history: RoomTurn[];
  audience: readonly string[];
  facts: readonly RoomFactEvent[];
}

const agreement = /说好了?|约好了?|约定|说定|定好|定在|就定|不见不散|按原计划|照旧|[零一二两三四五六七八九十\d]+点.{0,12}(?:出发|集合|碰面|见面|一起走|见吧|见[。！]|走[。！])/u;
const cancel = /取消|作废|不作数|不算数|算了吧|不去了|不去啦|不再去|不出发了|别等我|不用等我|先别等|不约了|不成行|不办了|不走了/u;
const decline = /拒绝|不接受|不同意|不愿意|不参加|不想(?:去|来|说|回答)|不方便(?:去|回答)|别再(?:提|问|邀请)|不必了|还是不了|我不了/u;
const proposal = /要不要(?:一起|去|来)|能不能一起|我提议|我建议|咱们.{0,18}吧|邀请你|一起.{1,18}(?:吧|吗|如何)|愿不愿意|愿意.{1,18}吗/u;
const reported = /听说|据说|转述|转告|有人说|他们说|她说|他说|听.{1,8}说|告诉你们|向大家说明|刚才.{0,12}(?:发现|看到|看见|得知)|(?:书店|店铺|商店|店里).{0,8}(?:打烊|关门|闭店)/u;
const guarded = /保密|秘密|暗号|口令|密码|私印|代号|别告诉|别外传|不能说|不要透露|不许说|不要告诉|别靠近|保持距离|私下再/u;
const speculative = /要是|假如|如果|可能|也许|似乎|猜测|打算|准备要|会不会|是不是|要不要取消|想取消|并未取消|没有取消|没取消|别取消|不取消|不要取消|不想取消|以为|据我猜/u;

export function isArrangement(text: string) {
  return agreement.test(text) || proposal.test(text);
}

// 同一句否定的是决定本身时，不从前半句截取应允。约好不做某件事仍可成立。
const negated = /(?:没(?:有)?|未曾?|不(?:能|算|是|愿)?|并非|别)\s*$/u;
function revisesDecision(text: string) {
  const match = agreement.exec(text);
  if (match && negated.test(text.slice(0, match.index))) return true;
  const tail = match ? text.slice(match.index + match[0].length) : text;
  const reversal = /改口|反悔|收回前言/u.exec(tail);
  if (reversal && !negated.test(tail.slice(0, reversal.index))) return true;
  return /(?:没(?:有)?|未曾?|不(?:能|想|愿|算|再)?)(?:决定|确定|定(?:下来)?|想好|答应|同意)(?=$|[，,。！!；;\s])/u.test(tail);
}

/** 旧版可能在引号出现前把动作当成台词发表。只按原文范围复核事实，不改发布编号、原件或见证哈希。 */
export function roomFactSegments(t: RoomTurn) {
  if (t.kind !== "role" || t.status !== "completed" || t.channel === "phone") return t.segments;
  const quote = t.content.search(ROOM_SPEECH_MARKER);
  if (quote <= 0 || !t.segments.some(s => s.kind === "speech" && s.endOffset !== undefined && s.endOffset <= quote))
    return t.segments;
  const corrected = t.segments.slice();
  for (const { index, ...change } of legacySpeakerCorrections(t.content, "story", t.name, t.segments))
    corrected[index] = { ...corrected[index]!, ...change };
  return corrected;
}

/** 已分离对白后仍留在旁白中的引号属于引用。先等宽遮去引文再断句，事实来源仍可定位到原文。 */
export function roomActionText(text: string) {
  let start = 0, masked = "";
  for (let i = 0; i < text.length; i++) {
    const quote = quoteSpanAt(text, i, text.length);
    if (!quote) continue;
    masked += text.slice(start, i) + " ".repeat(quote.end - i);
    start = quote.end;
    i = start - 1;
  }
  return masked + text.slice(start);
}

export function historicalAgreement(t: RoomTurn, epoch: number) {
  if (t.audienceSnapshot?.audienceEpoch === epoch || t.kind === "narrator") return false;
  if (!isArrangement(t.content)) return false;
  return extractRoomFacts(t).some(f => f.operation === "agreed" || f.operation === "proposed");
}

export function publicTurn(t: RoomTurn, audience: readonly string[], epoch: number, owner?: string): RoomTurn {
  const { previousScene, priorSpace, preSeat, disclosureProof, seatSnapshot, proposedAudience, beatIntent, beatFunction,
    budgetEvent, environmentUsage, audienceDetails, departureEpochs, ...rest } = t;
  const visible: RoomTurn = rest;
  const saved = seatSnapshot && owner && seatSnapshot.roleId === owner && seatSnapshot.summary && seatSnapshot.summaryWitnessIds &&
    (seatSnapshot.summaryEpoch ?? 0) === epoch && sharedWith(seatSnapshot.summaryWitnessIds, audience) &&
    sharedWith(audience, seatSnapshot.summaryWitnessIds) ? seatSnapshot : undefined;
  if (saved) visible.seatSnapshot = { roleId: owner!, name: t.name, assetId: null, present: true,
    summary: saved.summary!, summaryWitnessIds: saved.summaryWitnessIds!, summarizedThrough: saved.summarizedThrough ?? 0,
    summaryEpoch: epoch };
  if (historicalAgreement(t, epoch)) visible.historicalAgreement = true;
  // 早期快照可能沿用上一批听众的场记。只有来源范围足够时才保留该场景。
  if (t.before?.sceneScope?.paused && !sharedWith(t.before.sceneScope.witnesses, audience)) {
    visible.before = { present: t.witnesses, cast: t.before.cast ?? [], background: null };
    delete visible.afterLedger;
  }
  return visible;
}

function classify(text: string, action: boolean): [RoomFactEvent["kind"], FactOperation] | undefined {
  if (reported.test(text) && !/[?？]|吗[。！]?$/u.test(text)) return ["report", "reported"];
  if (speculative.test(text)) return;
  if (action) {
    if (/递给|拿起|放下|放进|收起|交给|接过|装进/u.test(text)) return ["object", "observed"];
    if (/离开|走进|走出|走到|抵达|回到/u.test(text)) return ["movement", "observed"];
    return;
  }
  if (proposal.test(text)) return ["arrangement", "proposed"];
  if (/[?？]|吗[。！]?$/u.test(text)) return;
  if (decline.test(text)) return ["arrangement", "declined"];
  if (cancel.test(text)) return ["arrangement", "cancelled"];
  if (/撤销|收回提议|撤回邀请/u.test(text)) return ["arrangement", "withdrawn"];
  if (/改约|改成|改到|改为|另约|推迟到|提前到/u.test(text)) return ["arrangement", "superseded"];
  if (agreement.test(text) && !revisesDecision(text)) return ["arrangement", "agreed"];
  if (/^(?:那|嗯[，,])?(?:我)?(?:同意|答应|可以|好啊|好的|没问题|行|好)[。！!，,\s]*$/u.test(text)) return ["arrangement", "accepted"];
  if (/已经(?:出发|动身)|正在路上/u.test(text)) return ["arrangement", "in_progress"];
  if (/已经(?:办完|完成|交还|归还|付清)|确已办妥/u.test(text)) return ["arrangement", "fulfilled"];
  if (guarded.test(text)) return ["boundary", "observed"];
}

/** 只登记原子事件，不在全房间提前归并“最终状态”。转述从本棒起算，绝不链接未在场者的原件。 */
export function extractRoomFacts(t: RoomTurn): RoomFactEvent[] {
  if (!publishedForHistory(t) || t.kind === "narrator" || t.mobile || !t.witnesses.length) return [];
  const events: RoomFactEvent[] = [];
  const hash = observationHash(t);
  const items = t.kind === "user" ? [{ text: t.content, kind: "speech", startOffset: 0 }] : roomFactSegments(t);
  let cursor = 0;
  let actions: string | undefined;
  let lastChoice: number | undefined;
  for (const [ordinal, segment] of items.entries()) {
    if ("otherSpeaker" in segment && segment.otherSpeaker) { lastChoice = undefined; continue; }
    const offset = segment.startOffset ?? t.content.indexOf(segment.text, cursor);
    if (offset < 0 || !t.content.startsWith(segment.text, offset)) continue;
    cursor = offset + segment.text.length;
    const action = segment.kind === "narration";
    const evidence = action ? (actions ??= roomActionText(t.content)).slice(offset, cursor) : segment.text;
    for (const m of evidence.matchAll(/[^。！!？?；;\n]+[。！!？?；;]*/gu)) {
      const value = m[0].trim();
      if (!value || /(?:原话|写着|念道|复述|引用)[：:，,“「]/u.test(value)) continue;
      // 动作可以夹在答复和改口之间。只复核本棒本人紧接的那一句，不动别的提议或别人的话。
      if (!action && lastChoice !== undefined) {
        if (!reported.test(value) && !/[?？]/u.test(value) && revisesDecision(value)) events.splice(lastChoice, 1);
        lastChoice = undefined;
      }
      const fact = classify(value, action);
      if (!fact) continue;
      const [kind, operation] = fact;
      if (t.status === "interrupted" && !["observed", "cancelled", "declined", "withdrawn"].includes(operation)) continue;
      const start = offset + m.index;
      const eventId = roomSourceHash([t.turnId, t.revision, ordinal, start, operation]);
      if (operation === "agreed" || operation === "accepted") lastChoice = events.length;
      events.push({ kind, operation, actorId: t.speakerRoleId ?? "player", seq: t.seq,
        eventId, factKey: eventId, span: [start, start + m[0].length],
        modality: t.status === "interrupted" ? "interrupted" : operation === "reported" ? "reported" : "direct",
        sources: [{ turnId: t.turnId, revision: t.revision, ordinal, sourceHash: hash }] });
    }
  }
  return events;
}

export const invalidatesPlan = (op: FactOperation) =>
  ["cancelled", "declined", "withdrawn", "superseded", "fulfilled"].includes(op);

const timeOf = (text: string) => /[零一二两三四五六七八九十\d]+(?:点(?:半)?|[:：]\d{2})/u.exec(text)?.[0];
export function factText(event: RoomFactEvent, t: RoomTurn) {
  return t.content.slice(...event.span);
}

/** 仅在已经逐条核验过见证与版本的流上串联。缺席者可以知道新表态，但不会获得其背后的原件。 */
export function foldRoomFacts(events: readonly RoomFactEvent[], sources: ReadonlyMap<string, RoomTurn>) {
  const active = new Map<string, RoomFactEvent>();
  const agreements = new Map<string, Set<string>>();
  const roots = new Map(events.map(event => [event.factKey, event]));
  const originalOf = (fact: RoomFactEvent) => sources.get(roots.get(fact.factKey)!.sources[0]!.turnId)!;
  const result: RoomFactEvent[] = [];
  for (const event of events) {
    const turn = sources.get(event.sources[0]!.turnId);
    if (!turn) continue;
    if (event.kind !== "arrangement") { result.push(event); continue; }
    if (event.operation === "proposed" || event.operation === "agreed") {
      active.set(event.eventId, event);
      result.push(event);
      continue;
    }
    const stamp = timeOf(factText(event, turn));
    const eligible = [...active.values()].filter(prior => {
      const original = originalOf(prior);
      return original.seq < turn.seq && ((original.speakerRoleId ?? "player") === event.actorId ||
        !original.addressedTo?.length || original.addressedTo.includes(event.actorId)) &&
        (event.operation !== "withdrawn" || (original.speakerRoleId ?? "player") === event.actorId);
    });
    const explicit = eligible.filter(p => p.sources.some(s => s.turnId === turn.replyToTurnId && s.revision === (turn.replyToRevision ?? 1)));
    const matched = stamp ? eligible.filter(p => timeOf(originalOf(p).content) === stamp) : [];
    const candidates = explicit.length ? explicit : matched.length ? matched :
      stamp && event.operation !== "superseded" ? [] : eligible;
    const previous = candidates.length === 1 ? candidates[0] : undefined;
    // 短答只能接续明确引用的提议，转述或同伴替答都不能凑齐当事人的同意。
    if (event.operation === "accepted" && (!previous || !explicit.length ||
        (originalOf(previous).speakerRoleId ?? "player") === event.actorId || !["proposed", "accepted"].includes(previous.operation))) continue;
    if (!previous) {
      result.push(eligible.length > 0 ? { ...event, operation: "uncertain" } : event);
      continue;
    }
    const origin = originalOf(previous);
    let operation: FactOperation = event.operation;
    if (operation === "accepted") {
      const yes = agreements.get(previous.factKey) ?? new Set<string>();
      if (yes.has(event.actorId)) continue;
      yes.add(event.actorId);
      agreements.set(previous.factKey, yes);
      if (origin.addressedTo?.length && origin.addressedTo.every(id => yes.has(id))) operation = "agreed";
    }
    const linked: RoomFactEvent = { ...event, factKey: previous.factKey, previousEventId: previous.eventId, operation,
      sources: [...event.sources, ...previous.sources] };
    result.push(linked);
    if (invalidatesPlan(operation)) {
      active.delete(previous.factKey);
      if (operation === "superseded" && stamp) {
        // 明确改约是新的候选条件，原先的同意不随它转移。
        const next = { ...event, operation: "proposed" as const, previousEventId: linked.eventId,
          eventId: roomSourceHash([event.eventId, "proposal"]), sources: linked.sources };
        result.push(next);
        active.set(next.factKey, next);
      }
    } else active.set(previous.factKey, linked);
  }
  return result;
}
