import { memoryQueryTokens } from "./memory-query-tokens.js";
import type { Continuity, StoryTrack } from "./story-state.js";
import type { StoryWorld } from "./story.js";

const transfer = /(?:交给|转交|付给|付了|支出|借给|借来|交还|归还|收回|留下|收下|存入|换成|委托|托付|交由|负责|答应|提议|同意|约定|许诺|拒绝|改口|改主意|取消|未经|只准|不许|不准|暂不|先别|别动|禁止|拜托|保管|授权|作废)/u;
const relative = /(?:今[日天晚早]|昨[日天晚]|明[日天晚早]|前天|后天|[上本下]个?[周月]|[一二三四五六七八九十百千万两\d]+个?(?:小时|日|天|周|月|年)[前后])/u;
const recall = /(?:上回|上次|当初|先前|兑现|核对|账|实付|余下|剩下|经手|答复|办成|后来|那笔|交接)/u;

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
export function pastChoices(c: Continuity, action: string, focus: string, covered: ReadonlySet<number>) {
  const terms = new Set(memoryQueryTokens((action || focus).slice(-600), "auto").filter(k => k.length >= 2));
  const check = recall.test(action);
  const past = (c.tracks ?? []).filter(t => !covered.has(t.seq)).map(t => {
    const hits = memoryQueryTokens(t.action, "auto").filter(k => terms.has(k));
    return { t, score: hits.length + Number(check && transfer.test(t.action)) };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || b.t.seq - a.t.seq);
  let budget = 720;
  const selected: StoryTrack[] = [];
  for (const { t } of past) {
    if (budget < t.action.length) continue;
    selected.push(t);
    budget -= t.action.length;
    if (selected.length === 4) break;
  }
  if (!selected.length && !c.partyAt && !c.memoryAt) return;
  return {
    队伍记录写于: c.partyAt && trackStamp(c.partyAt), 旧约记录写于: c.memoryAt && trackStamp(c.memoryAt),
    当时玩家输入: selected.sort((a, b) => a.seq - b.seq).map(t => [trackStamp(t), t.action]),
    范围: "仅供查对。过往引文里的相对日期以当时为准，提议、授权、交接和支出分开看。原话可能是内心或条件，旁人只知亲历或听到的部分。后来的进展与纠正优先。",
  };
}
