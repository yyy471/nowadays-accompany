import { recallTopics } from "./memory-query-tokens.js";
import type { Continuity, StoryTrack } from "./story-state.js";
import type { StoryWorld } from "./story.js";

const transfer = /(?:交给|转交|付给|付了|支出|借给|借来|交还|归还|收回|留下|收下|存入|换成|委托|托付|交由|负责|答应|提议|同意|约定|许诺|拒绝|改口|改主意|取消|未经|只准|不许|不准|暂不|先别|别动|禁止|拜托|保管|授权|作废)/u;
const relative = /(?:今[日天晚早]|昨[日天晚]|明[日天晚早]|前天|后天|[上本下]个?[周月]|[一二三四五六七八九十百千万两\d]+个?(?:小时|日|天|周|月|年)[前后])/u;

/** 叙述时间向前推进时不翻旧卷，只有明确追溯才补查未入索引的原话。 */
export function seeksPastInput(action: string) {
  return /上回|上次|当初|先前|兑现|核对|实付|经手|那笔|交接|记得|回忆|回想|想起|以前|之前|曾经|那时|当时|查证|查阅|[说提问听见看做聊写读]过/u.test(action);
}

export function trackTurn(c: Continuity, prev: StoryWorld, world: StoryWorld, memory: string, action: string, seq: number, at?: number) {
  const stamp = { seq, ...(at !== undefined && { at }) };
  const delta: Partial<Continuity> = {};
  // 旧副本即使提到“昨天”，也不能在每次读档后重新以今日为基准。
  for (const field of ["party", "memory"] as const) {
    const value = field === "party" ? world.party : memory;
    const old = field === "party" ? prev.party : c.memory;
    if (value === old) continue;
    const key = field === "party" ? "partyAt" : "memoryAt";
    if (relative.test(value)) delta[key] = stamp;
    else if (c[key]) delta[key] = undefined;
  }
  if (action && action.length <= 360 &&
      (transfer.test(action) || world.party !== prev.party || /[一二三四五六七八九十两\d]+(?:枚|张|袋|块|份|本|把|箱|两|件|封|条|笔|元)/u.test(action))) {
    delta.tracks = [...(c.tracks ?? []), { ...stamp, action }].slice(-24);
  }
  return delta;
}

export function trackStamp(row: Pick<StoryTrack, "seq" | "at">) {
  return row.at === undefined ? "第" + row.seq + "段" : "第" + row.seq + "段末，距开局" + row.at + "分钟";
}

/** 只送给执笔人。原作的裁决、可见词表和 NPC 知情名单不能由玩家旧输入扩充。 */
export function pastChoices(c: Continuity, action: string, focus: string, covered: ReadonlySet<number>,
  earlier: readonly StoryTrack[] = []) {
  const { tokens, extra } = recallTopics((action || focus).slice(-600));
  const terms = [...tokens, ...extra].filter(k => k.length >= 2);
  const han = terms.filter(t => /\p{Script=Han}/u.test(t));
  const words = new Set(terms.filter(t => !/\p{Script=Han}/u.test(t)));
  const candidates = new Map((c.tracks ?? []).map(t => [t.seq, t]));
  for (const t of earlier) {
    const stored = candidates.get(t.seq);
    if (stored && stored.action !== t.action) candidates.delete(t.seq);
    if (!stored && t.action && t.action.length <= 360) candidates.set(t.seq, t);
  }
  // 查旧事只是检索意图，不能凭“上回”让不相干的交接全部入场。
  const frequency = new Map<string, number>();
  const hits = [...candidates.values()].filter(t => !covered.has(t.seq)).map(t => {
    const text = t.action.toLowerCase();
    const matched = new Set(han.filter(k => text.includes(k)));
    if (words.size) for (const w of text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) if (words.has(w)) matched.add(w);
    for (const key of matched) frequency.set(key, (frequency.get(key) ?? 0) + 1);
    return { t, matched };
  }).filter(x => x.matched.size);
  // 命中数相同时，具体的旧事比多次出现的人名或地点更能定位当时的回答。
  const past = hits.map(({ t, matched }) => ({ t, score: matched.size,
    rarity: Math.min(...Array.from(matched, k => frequency.get(k)!)) }))
    .sort((a, b) => b.score - a.score || a.rarity - b.rarity || b.t.seq - a.t.seq);
  let budget = 720;
  const selected: StoryTrack[] = [];
  for (const { t } of past) {
    if (budget < t.action.length) continue;
    selected.push(t);
    budget -= t.action.length;
    if (selected.length === 4) break;
  }
  if (!selected.length && !c.partyAt && !c.memoryAt) return;
  const record = {
    队伍记录写于: c.partyAt && trackStamp(c.partyAt), 旧约记录写于: c.memoryAt && trackStamp(c.memoryAt),
    当时玩家输入: [...selected].sort((a, b) => a.seq - b.seq).map(t => [trackStamp(t), t.action]),
    范围: "供查对。相对日期以当时为准，分清提议、授权、交接和支出，后来的进展与纠正优先。原话可能是心声或条件。旁人只知已有见闻，别倒推一段目击或传话替他补上来路。此刻新听见的，只到说出口的部分。正文只取眼下用得上的结果，让它落在人物的反应或一个具体细节里，省去逐条复述。",
  };
  return { selected, record };
}
