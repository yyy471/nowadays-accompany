import { pastChoices, relativeTimeCue, seeksPastInput, trackStamp, trackTurn } from "./story-tracks.js";
import { AppError } from "./errors.js";
import type { ModelMessage, ModelSystemBlock } from "./model.js";
import { excerptWithStance } from "./story-progress.js";
import { writingGuide } from "./writing-style.js";
import { statedSceneTime } from "./player-input.js";
import {
  character, characterLockedFields, hasCharacterProtection, isCharacterFieldLocked,
  revisedArticle, storyWorld,
  type Article, type StoryBudget, type StoryFrame, type StoryTurn, type StoryWorld, type TurnHeader,
} from "./story.js";
export type { StoryBudget } from "./story.js";
import { currentVolume, type Manuscript, type StoryTrack } from "./story-state.js";
import { enrichWorld } from "./story-review.js";
import { narrativeStyle, writerProtocol, type StoryPatch } from "./story-writing.js";
import { derivedBalances, summarySupported, supportedSentences, type DerivedBalance } from "./summary-evidence.js";

export function replace<T>(values: T[], key: (v: T) => string, next: T) {
  const i = values.findIndex(value => key(value) === key(next));
  if (i === -1) values.push(next);
  else values[i] = next;
}

/** 撤回只处理剧情事实，当前设置、锁住的设定和手工纠正另行保留。 */
export function restoreBefore(current: Manuscript, previous: Manuscript): Manuscript {
  let { world } = previous.head;
  for (const item of current.continuity.supplements ?? []) {
    if (item.revision > previous.head.revision) world = enrichWorld(world, item.changes, true);
  }
  const { head } = current;
  for (const item of head.world.lore.filter(v => v.locked)) replace(world.lore, v => v.title, item);
  // 撤回时：剧情字段回退到前像，但保护状态（全卡锁/字段级锁/已解除）始终以用户当前最新选择为准；
  // 若某人物是本轮新登场且仅做字段级保护，只保留姓名与受保护字段，不把已撤回的本轮动态关系带回前像。
  const currentPeople = new Map(head.world.people.map(p => [p.name, p]));
  world.people = world.people.map(prev => {
    const curr = currentPeople.get(prev.name);
    if (!curr) return prev;
    // 撤回恢复前像的在场状态（present），避免把撤回轮里的离场/到场变化残留下来。
    if (curr.locked) return { ...curr, present: prev.present };
    if (curr.lockedFields?.length) {
      const merged = { ...prev, locked: false, lockedFields: [...curr.lockedFields] };
      for (const field of curr.lockedFields) merged[field] = curr[field];
      return merged;
    }
    const unlocked = { ...prev, locked: false };
    delete unlocked.lockedFields;
    return unlocked;
  });
  for (const curr of head.world.people) {
    if (world.people.some(p => p.name === curr.name)) continue;
    if (curr.locked) {
      world.people.push({ ...curr, present: false });
    } else if (curr.lockedFields?.length) {
      const preserved = character.parse({
        name: curr.name,
        present: false,
        locked: false,
        lockedFields: [...curr.lockedFields],
      });
      for (const field of curr.lockedFields) preserved[field] = curr[field];
      world.people.push(preserved);
    }
  }
  for (const change of current.continuity.corrections ?? []) {
    world.facts = world.facts.filter(f => f.subject !== change.subject);
    if (change.detail) world.facts.push(change);
  }
  const { manualDirection, appearanceRevision, corrections } = current.continuity;
  const continuity = { ...previous.continuity, corrections: corrections ?? [], supplements: current.continuity.supplements ?? [] };
  if (manualDirection && manualDirection.revision !== previous.continuity.manualDirection?.revision) {
    world.direction = world.focus = manualDirection.value;
    Object.assign(continuity, { manualDirection, drift: [], awaiting: false, dwell: 0, handback: 0 });
  }
  const changed = appearanceRevision !== previous.continuity.appearanceRevision;
  if (appearanceRevision !== undefined) continuity.appearanceRevision = appearanceRevision;
  return { head: { ...head, world, validFrom: changed ? head.validFrom : previous.head.validFrom }, continuity };
}

/** 只对检索材料做预算裁切。锁定项、已确认正史和永久变化永远单独保留。 */
function within<T>(items: T[], limit: number): T[] {
  const result: T[] = [];
  limit -= 2; // 数组两端，随后每条还要计入分隔逗号。
  for (const item of items) {
    const size = JSON.stringify(item).length + Number(result.length > 0);
    if (size <= limit) { limit -= size; result.push(item); }
  }
  return result;
}

const zhWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** 在长段落内围绕命中关键词提取包含完整句与否定条件的上下文窗口，确保匹配规则不被句首截断吞掉（Codex M8-4）。 */
function matchCenteredSlice(unit: string, terms: readonly string[], cap: number): string {
  if (unit.length <= cap) return unit;
  const normUnit = unit.normalize("NFKC").toLowerCase();
  let hitPos = -1;
  let hitLen = 0;
  for (const term of terms) {
    if (term.length < 2) continue;
    const pos = normUnit.indexOf(term);
    if (pos >= 0) {
      hitPos = pos;
      hitLen = term.length;
      break;
    }
  }
  if (hitPos < 0) {
    return unit.slice(0, Math.max(16, cap - 1)).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  }
  // 尽量对齐完整句界，保住命中句及其紧邻的否定/例外条件。
  let sentStart = hitPos;
  while (sentStart > 0 && !/[。！？!?\n]/u.test(unit[sentStart - 1]!)) sentStart -= 1;
  let sentEnd = Math.min(unit.length, hitPos + hitLen);
  while (sentEnd < unit.length && !/[。！？!?\n]/u.test(unit[sentEnd]!)) sentEnd += 1;
  if (sentEnd < unit.length) sentEnd += 1;

  let start = sentStart;
  let end = sentEnd;
  if (end - start > cap) {
    const before = Math.floor((cap - hitLen) * 0.35);
    start = Math.max(0, hitPos - before);
    end = Math.min(unit.length, start + cap);
    start = Math.max(0, end - cap);
  } else {
    const extra = cap - (end - start);
    const padLeft = Math.floor(extra * 0.4);
    start = Math.max(0, start - padLeft);
    end = Math.min(unit.length, start + cap);
    start = Math.max(0, end - cap);
  }
  // 避开代理对撕裂。
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(unit[start]!)) start += 1;
  if (end < unit.length && /[\uD800-\uDBFF]/u.test(unit[end - 1]!)) end -= 1;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < unit.length ? "…" : "";
  const innerCap = Math.max(16, cap - prefix.length - suffix.length);
  if (end - start > innerCap) {
    if (hitPos + hitLen >= end - 8) {
      start = Math.max(0, end - innerCap);
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(unit[start]!)) start += 1;
    } else {
      end = Math.min(unit.length, start + innerCap);
      if (end < unit.length && /[\uD800-\uDBFF]/u.test(unit[end - 1]!)) end -= 1;
    }
  }
  const slice = unit.slice(start, end).replace(/[\uD800-\uDBFF]$/u, "");
  return prefix + slice + suffix;
}

/** 按实际 JSON 序列化字节收缩文本长度，优先围绕命中词窗口收缩，防止反斜杠/引号转义时把末尾命中规则裁掉（Codex M8-4）。 */
function shrinkTextToJsonBudget(
  meta: Omit<Article, "text">,
  text: string,
  tailNote: string,
  maxJsonBytes: number,
  prioritizedTerms: readonly string[] = [],
): string | null {
  const full = text + tailNote;
  if (JSON.stringify({ ...meta, text: full }).length <= maxJsonBytes) return full;
  let lo = 16;
  let hi = text.length;
  let best = "";
  const normText = text.normalize("NFKC").toLowerCase();
  const hasMatch = prioritizedTerms.some(t => t.length >= 2 && normText.includes(t));
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const body = hasMatch
      ? matchCenteredSlice(text, prioritizedTerms, mid)
      : text.slice(0, mid).replace(/[\uD800-\uDBFF]$/u, "");
    const candidate = body + tailNote;
    if (JSON.stringify({ ...meta, text: candidate }).length <= maxJsonBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || null;
}

/** 对超出剩余预算的命中长条目按当前情境做结构化分段摘录，绝不让已命中长世界书静默隐身。 */
function excerptArticle(item: Article, query: string, action: string, maxJsonBytes: number): Article | null {
  if (JSON.stringify(item).length <= maxJsonBytes) return item;
  const { text: _original, ...meta } = item;
  const overhead = JSON.stringify({ ...meta, text: "" }).length + 4;
  const approxTextBudget = Math.floor((maxJsonBytes - overhead) * 0.9);
  if (approxTextBudget < 24) return null;

  const rawUnits = item.text.split(/\n+/u).map(s => s.trim()).filter(Boolean);
  const units = rawUnits.length > 1
    ? rawUnits
    : item.text.split(/(?<=[。！？!?])/u).map(s => s.trim()).filter(Boolean);
  if (!units.length) return null;

  const actionTerms = profileContentWords(action).filter(t => t.length >= 2);
  const keywordTerms = (item.keywords ?? []).filter(k => k.length >= 2).map(k => k.normalize("NFKC").toLowerCase());
  const queryTerms = profileContentWords(query).filter(t => t.length >= 2);
  const prioritizedTerms = [...new Set([...actionTerms, ...keywordTerms, ...queryTerms])];
  const actionTermSet = new Set(actionTerms);
  const allTermSet = new Set(prioritizedTerms);

  const gapMarker = "\n…（其余细则略）…\n";
  const tailNote = maxJsonBytes < 360 ? "\n…（节选）" : "\n…（条文较长，已按当前情境摘录核心与相关段落）";
  const usableBudget = Math.max(40, approxTextBudget - tailNote.length - 8);

  // 单段超长且命中词在段中/段尾时，保留简短开头总纲 + 围绕命中位置的上下文窗口（Codex M8-4）。
  if (units.length === 1) {
    const single = units[0]!;
    const hasHit = prioritizedTerms.some(t => single.normalize("NFKC").toLowerCase().includes(t));
    let combined: string;
    if (hasHit && single.length > usableBudget) {
      const headBudget = Math.min(80, Math.floor(usableBudget * 0.25));
      const matchBudget = Math.max(48, usableBudget - headBudget - 4);
      const matchPart = matchCenteredSlice(single, prioritizedTerms, matchBudget);
      const headPart = single.slice(0, headBudget).replace(/[\uD800-\uDBFF]$/u, "");
      combined = matchPart.startsWith(headPart.slice(0, 16)) ? matchPart : `${headPart}…\n${matchPart}`;
    } else {
      combined = single.slice(0, usableBudget).replace(/[\uD800-\uDBFF]$/u, "");
    }
    const shrunk = shrinkTextToJsonBudget(meta, combined, tailNote, maxJsonBytes, prioritizedTerms);
    return shrunk ? { ...item, text: shrunk } : null;
  }

  const selected = new Map<number, string>();
  const render = () => {
    const indices = [...selected.keys()].sort((a, b) => a - b);
    let out = "";
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i]!;
      const part = selected.get(idx)!;
      if (i > 0) out += idx > indices[i - 1]! + 1 ? gapMarker : "\n";
      out += part;
    }
    return out + tailNote;
  };

  // 先保住首段核心定义（最多占可用预算 28%），若首段本身很长且含命中词则围绕命中展开。
  const headCap = Math.max(48, Math.min(usableBudget, Math.floor(usableBudget * 0.28)));
  selected.set(0, matchCenteredSlice(units[0]!, prioritizedTerms, headCap));

  const ranked = units.slice(1).map((unit, idx) => {
    const norm = unit.normalize("NFKC").toLowerCase();
    let score = 0;
    for (const term of actionTermSet) if (norm.includes(term)) score += 6;
    for (const term of allTermSet) if (norm.includes(term)) score += 2;
    return { index: idx + 1, unit, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index);

  for (const row of ranked) {
    const unitCap = Math.max(80, Math.floor(usableBudget * (row.score > 0 ? 0.55 : 0.35)));
    const candidate = matchCenteredSlice(row.unit, prioritizedTerms, unitCap);
    selected.set(row.index, candidate);
    if (JSON.stringify({ ...meta, text: render() }).length > maxJsonBytes) {
      selected.delete(row.index);
    }
  }

  let finalText = render();
  while (JSON.stringify({ ...meta, text: finalText }).length > maxJsonBytes && selected.size > 1) {
    // 优先保留首段与最高分命中段，从低分未命中段开始裁除。
    const lowest = [...selected.keys()].filter(k => k !== 0).at(-1);
    if (lowest === undefined) break;
    selected.delete(lowest);
    finalText = render();
  }
  // Codex M8-4：若高转义多段文本导致最高分命中段被整体丢弃而仅剩首段，改以最高分命中段为中心按 JSON 预算二分收缩，绝不丢失命中规则。
  const topMatch = ranked.find(r => r.score > 0);
  if (topMatch && !selected.has(topMatch.index)) {
    const shrunkMatch = shrinkTextToJsonBudget(meta, topMatch.unit, tailNote, maxJsonBytes, prioritizedTerms);
    if (shrunkMatch) return { ...item, text: shrunkMatch };
  }
  if (JSON.stringify({ ...meta, text: finalText }).length > maxJsonBytes) {
    const fallbackBody = topMatch
      ? matchCenteredSlice(topMatch.unit, prioritizedTerms, usableBudget)
      : matchCenteredSlice(units[0]!, prioritizedTerms, usableBudget);
    const shrunk = shrinkTextToJsonBudget(meta, fallbackBody, tailNote, maxJsonBytes, prioritizedTerms);
    return shrunk ? { ...item, text: shrunk } : null;
  }
  return { ...item, text: finalText };
}

export function activeLore(lore: Article[], query: string, budget = 6500, action = ""): Article[] {
  // 按实际发往模型的投影结构（剥离仅作内部溯源的 citation，含 null）计量预算，避免未发送元数据挤占紧凑预算下的直接命中（Codex M8-4）。
  const stripCitation = (a: Article): Article => {
    if (!("citation" in a)) return a;
    const { citation: _omit, ...rest } = a;
    return rest;
  };
  const fixed = lore.filter(a => a.locked).map(stripCitation);
  const score = (a: Article, source: string) => (source.includes(a.title) ? 10 : 0)
    + Math.min(6, a.keywords?.filter(k => k.length > 1 && source.includes(k)).length ?? 0);
  const ranked = lore.filter(a => !a.locked).map(a => ({ a: stripCitation(a), weight: score(a, action) * 20 + score(a, query) }))
    .sort((a, b) => b.weight - a.weight);
  const rest = ranked.map(r => r.a);
  const hits = ranked.filter(r => r.weight).map(r => r.a);
  if (!hits.length) return fixed;

  // 先基于高相关命中源（含长条目）扩展最多两跳关联条目；紧凑预算下多条直接命中优先于二跳关联条目，防止关联池饿死直接命中（Codex M8-4）。
  const hitSet = new Set(hits);
  const neighbors = new Set<Article>();
  let layer = hits.slice(0, 6);
  for (let i = 0; i < 2 && layer.length; i++) {
    const next: Article[] = [];
    for (const source of layer) {
      for (const linked of rest.filter(a => !hitSet.has(a) && !neighbors.has(a) && source.text.includes(a.title)).slice(0, 2)) {
        neighbors.add(linked);
        next.push(linked);
      }
    }
    layer = next;
  }
  const prioritizeDirectFirst = hits.length >= 2 && budget < 1200;
  const preRelated = prioritizeDirectFirst ? [] : within([...neighbors], Math.floor(budget * 0.4));
  const preRelatedSize = preRelated.length ? JSON.stringify(preRelated).length : 0;
  let directPool = prioritizeDirectFirst
    ? budget - 2
    : Math.max(Math.ceil(budget * 0.6), budget - preRelatedSize) - 2;
  const hitSizes = hits.map(item => JSON.stringify(item).length);
  const totalHitsSize = hitSizes.reduce((sum, n) => sum + n + 1, 0);
  const directSelected: Article[] = [];
  for (let i = 0; i < hits.length; i++) {
    const item = hits[i]!;
    const sep = Number(directSelected.length > 0);
    const fullSize = hitSizes[i]! + sep;
    const remainingHits = hits.length - i;
    // 多条直接命中且总长超预算时按剩余条数均分保底槽位（支持 800 预算下 3 条以上直接命中同时保留，Codex M8-4）。
    const minSlot = directPool >= 1200 ? 320 : 140;
    const maxShareableHits = Math.max(1, Math.min(remainingHits, Math.floor((directPool + 1) / minSlot)));
    const needsFairCap = maxShareableHits > 1 && totalHitsSize > directPool;
    const fairCap = needsFairCap
      ? Math.max(minSlot, Math.floor((directPool - (maxShareableHits - 1)) / maxShareableHits))
      : directPool - sep;
    if (fullSize <= directPool && (!needsFairCap || fullSize <= fairCap)) {
      directSelected.push(item);
      directPool -= fullSize;
      continue;
    }
    if (directPool < 120) continue;
    const slotLimit = Math.min(directPool - sep, fairCap);
    const excerpted = excerptArticle(item, query, action, slotLimit);
    if (!excerpted) continue;
    const excerptSize = JSON.stringify(excerpted).length + sep;
    if (excerptSize <= directPool) {
      directSelected.push(excerpted);
      directPool -= excerptSize;
    }
  }
  const related = prioritizeDirectFirst
    ? within([...neighbors], Math.min(Math.floor(budget * 0.4), Math.max(0, directPool)))
    : preRelated;
  // 预算是上限。没命中的正文不会因为有空位就反复入场，基础规则另列在索引中。
  return [...fixed, ...directSelected, ...related];
}

// 只认保存在当前版本中的整句。截断过的接管不能从 action 元数据恢复。
function retainedInput(turn: Pick<StoryTurn, "frames" | "action"> | undefined) {
  if (!turn?.action) return undefined;
  const first = turn.frames[0];
  return first?.speaker === "我" && first.text === turn.action ? turn.action : undefined;
}

const recentTextLimit = 13000;

interface RecordBudgets {
  recentTextLimit: number;
  loreBudget: number;
  elsewhereBudget: number;
  rulesBudget: number;
  rememberedBudget: number;
  earlierEventsBudget: number;
  chronicleLimit: number;
  chronicleSummaryBudget: number;
  onlyPresentOrLockedCast: boolean;
}

const DEFAULT_RECORD_BUDGETS: RecordBudgets = {
  recentTextLimit,
  loreBudget: 8500,
  elsewhereBudget: 2400,
  rulesBudget: 3000,
  rememberedBudget: 1500,
  earlierEventsBudget: 2400,
  chronicleLimit: Infinity,
  chronicleSummaryBudget: 24000,
  onlyPresentOrLockedCast: false,
};

function fitsStoryBudget(system: string, user: string, budget?: StoryBudget): boolean {
  if (!budget) return true;
  const total = system + "\n" + user;
  if (budget.maxInputChars !== undefined && total.length > budget.maxInputChars) return false;
  if (budget.maxInputTokens !== undefined && budget.estimateTokens) {
    if (budget.estimateTokens(total) > budget.maxInputTokens) return false;
  }
  return true;
}

/**
 * 按完整分镜/完整句尾向保留原文，避免 `.slice(-limit)` 截断说话人标签或否定词（例如把「阿梨：不同意」切成「同意」）。
 */
function tailWithinFrames(lines: readonly string[], limit: number): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const sep = kept.length ? 1 : 0;
    if (used + line.length + sep <= limit) {
      kept.unshift(line);
      used += line.length + sep;
      continue;
    }
    if (!kept.length) {
      const colon = line.indexOf("：");
      const prefix = colon >= 0 && colon <= 24 ? line.slice(0, colon + 1) : "";
      const body = prefix ? line.slice(prefix.length) : line;
      const sentences = body.split(/(?<=[。！？!?\n])/u).filter(Boolean);
      const tail: string[] = [];
      let rem = limit - prefix.length;
      for (let j = sentences.length - 1; j >= 0; j--) {
        const s = sentences[j]!;
        if (s.length <= rem) {
          tail.unshift(s);
          rem -= s.length;
        } else break;
      }
      if (tail.length) kept.unshift(prefix + tail.join(""));
    }
    break;
  }
  return kept.join("\n");
}

function publicRecord(manuscript: Manuscript, recent: StoryTurn[], action: string, chapterHeaders: TurnHeader[],
  writerInputs?: readonly StoryTrack[], readTurn?: (id: string) => StoryTurn | null, lookup = action,
  limits: RecordBudgets = DEFAULT_RECORD_BUDGETS, earlierHeaders: readonly TurnHeader[] = []) {
  const { head, continuity } = manuscript;
  const { lore, people, ...permanent } = head.world;
  const raw = recent.slice(-3).flatMap(turn => turn.frames.map(line => line.text)).join("\n");
  const query = [action, permanent.direction, permanent.focus, permanent.place, permanent.party, raw].join("\n");
  const cast = limits.onlyPresentOrLockedCast
    ? people.filter(p => hasCharacterProtection(p) || p.present)
    : people.filter(p => hasCharacterProtection(p) || p.present || query.includes(p.name));
  const elsewhere = people.filter(p => !cast.includes(p));
  const articles = activeLore(lore, query + "\n" + cast.map(p => p.name).join("、"), limits.loreBudget, action);
  const activeTitles = new Set(articles.map(a => a.title));
  // 未命中的档案只取第一句，给新场景留出查找依据，避免同一规则被重新发明。
  const intro = (s: string) => s.match(/^[^。！？\n]{1,100}[。！？\n]/u)?.[0] ?? (s.length <= 100 ? s : "");
  const rules = limits.rulesBudget > 0
    ? lore.filter(a => !activeTitles.has(a.title)).map(a => [a.title, intro(a.text) || a.text.slice(0, 80) + "…"])
    : [];
  // 原话与当时的回应一起读。按段号核对，避免把同一句话在不同日期的两次出现当成一次。
  const tracks = new Map((writerInputs ? continuity.tracks : undefined)?.map(t => [t.seq, t]));
  const covered = new Set<number>();
  const turnLines = recent.map(turn => {
    const input = retainedInput(turn);
    const track = tracks.get(turn.sequence);
    // 编辑后的段落不再允许从旧索引补回原句。
    if (track && track.action !== input) covered.add(turn.sequence);
    const stamp = track && track.action === input ? trackStamp(track) + "｜" : "";
    return turn.frames.map((f, i) => {
      const label = i === 0 && input ? stamp + "玩家接管原文" : f.speaker || "旁白";
      return label + "：" + f.text;
    });
  });
  const history = turnLines.map(lines => lines.join("\n"));
  // 按完整段或完整分镜向后组装最近原文，绝不在字符中间截断说话人或否定词。
  const keptTurns: string[] = [];
  let budget = limits.recentTextLimit;
  for (let i = history.length - 1; i >= 0; i--) {
    const text = history[i]!;
    const sep = keptTurns.length ? 2 : 0;
    if (text.length + sep <= budget) {
      keptTurns.unshift(text);
      covered.add(recent[i]!.sequence);
      budget -= text.length + sep;
    } else {
      const partial = tailWithinFrames(turnLines[i]!, budget - sep);
      if (partial) keptTurns.unshift(partial);
      break;
    }
  }
  const recentText = keptTurns.join("\n\n");
  const opening = currentVolume(head);
  // 取过的段落未必装得进原文区。截掉的部分要能查到同一段的回应，不能只剩玩家的提议。
  const allowCrossVolume = earlierHeaders.length > 0 || seeksPastInput(lookup);
  const currentVolSeqs = [
    ...recent.filter(t => t.volume === opening.number).map(t => t.sequence),
    ...chapterHeaders.filter(h => h.volume === opening.number).map(h => h.sequence),
  ];
  const currentVolumeMinSeq = opening.number > 1
    ? (currentVolSeqs.length ? Math.min(...currentVolSeqs) : Infinity)
    : undefined;
  const past = writerInputs
    ? pastChoices(continuity, lookup, permanent.focus, covered, writerInputs, {
        currentVolume: opening.number,
        allowCrossVolume,
        ...(currentVolumeMinSeq !== undefined ? { currentVolumeMinSeq } : {}),
      })
    : undefined;
  const matches = new Set(past?.selected.map(t => t.seq));
  const recentById = new Map(recent.map(t => [t.id, t]));
  const notes = chapterHeaders.filter(h => !covered.has(h.sequence)).map(h => recentById.get(h.id) ?? h);
  const crossVolumeMatches = matches.size && earlierHeaders.length
    ? earlierHeaders.filter(h => matches.has(h.sequence) && !covered.has(h.sequence) && !notes.some(n => n.sequence === h.sequence))
    : [];
  const echoes = [
    ...crossVolumeMatches,
    ...notes.filter(h => matches.has(h.sequence) || h.people.some(name => query.includes(name)) ||
      (!!h.place && h.place === permanent.place)),
  ];
  // 先给配对结果留预算，最终仍按发生顺序排列。只摘完整答复，过长时用已存的该段场记。
  const best = readTurn && past?.selected[0];
  const priority = (seq: number) => seq === best?.seq ? 2 : Number(matches.has(seq));
  const paired = echoes.reverse().sort((a, b) => priority(b.sequence) - priority(a.sequence));
  const remembered = limits.rememberedBudget > 0 ? within(paired.map(t => {
    // 明确回问才按当前卷的段落 ID 补读最相关的一条。用原话校验编辑与重写，不给导演或事件裁决扩充见闻。
    const exact = best?.seq === t.sequence;
    const turn = matches.has(t.sequence) && (recentById.get(t.id) ?? (exact && readTurn?.(t.id)));
    if (turn && exact && retainedInput(turn) !== best.action) return [t.sequence, t.summary] as const;
    const reply = turn && retainedInput(turn) && turn.frames.slice(1).map(f => (f.speaker || "旁白") + "：" + f.text).join("\n");
    return [t.sequence, reply && reply.length <= (exact ? 900 : 300) ? reply : t.summary] as const;
  }), limits.rememberedBudget).sort(([a], [b]) => a - b) : [];
  const mentioned = new Set(remembered.map(([seq]) => seq));
  // 大段输入沿用最近原文的预算，不截取片段反复强调，避免丢掉前提或否定词。
  const last = action ? undefined : retainedInput(recent.slice().reverse().find(t => !!t.action));
  const allChronicles = head.volumes.filter(v => v.chronicle).map(v => [v.number, v.title, v.chronicle]);
  // 显式处理 chronicleLimit <= 0，避免 JS Array.prototype.slice(-0) 等价于 slice(0) 返回全部旧卷。
  const chronicles = limits.chronicleLimit <= 0
    ? []
    : Number.isFinite(limits.chronicleLimit)
      ? allChronicles.slice(-limits.chronicleLimit)
      : allChronicles;
  return {
    书名与主角: head.page, 卷次: opening.number, 卷名: opening.title, 可变规划: opening.outline,
    历卷编年史: chronicles,
    现在: permanent, 当前在场配角: cast.filter(p => p.present).map(p => p.name), 核心及相关人物: cast,
    其他人物索引: limits.elsewhereBudget > 0
      ? within(elsewhere.map(p => [p.name, intro(p.identity) || p.identity.slice(0, 60), p.bond.slice(0, 55)]), limits.elsewhereBudget)
      : [],
    世界书: articles.map(({ citation: _source, ...record }) => record),
    其他世界规则摘要: limits.rulesBudget > 0 ? within(rules, limits.rulesBudget) : [],
    有关旧事: remembered,
    同卷较早事件: limits.earlierEventsBudget > 0
      ? within(notes.filter(t => !mentioned.has(t.sequence)).reverse().map(t => [t.sequence, t.summary]), limits.earlierEventsBudget).reverse()
      : [],
    // 旧资料放在近景之前，避免最后读到的过往原话变成当下对白或下一段的起点。
    旧事依据: past?.record,
    旧约与记忆: continuity.memory, 上轮留在中途待核对的现场: continuity.unsettled || undefined,
    最近原文: recentText,
    最近一次玩家接管原话: last && last.length <= 1200 ? last : undefined,
  };
}

// 一句内心回想后紧跟对外的直接问话时，对方只能接住动作和问话。原输入照常显示和存档。
// 纯独白、回忆本身是问题、主动转述及引语归属不清时保留原文。
function outwardQuestion(input: string) {
  const match = /^我(?:忽然|突然|又|在心里|暗自|不禁|默默)?(?:想起|回想起|记起|忆起|想到)([^，。；！？“”「」\n]{1,160})[，。；]\s*(.+)$/u.exec(input);
  if (!match || /[?？]|告诉|说出|提起|转述|回忆一下|决定|打算/u.test(match[1]!)) return input;
  const rest = match[2]!;
  if (!/^[^“”「」\n]{0,80}[“「][^“”「」\n]+[？?][”」]$/u.test(rest) ||
      /心[中里]|默念|暗想|设想|假如|告诉|提起|说出|转述|没说|不说|写下/u.test(rest)) return input;
  return rest;
}

// 按从低到高的重要性阶梯自适应裁剪辅助材料，绝不静默丢弃玩家原话、控制权、原作裁决与锁定设定。
const ADAPTIVE_TIERS: readonly Partial<RecordBudgets & { compactStyle?: boolean; dropOutline?: boolean }>[] = [
  {},
  { compactStyle: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 1200, chronicleLimit: 2, chronicleSummaryBudget: 10000 },
  { compactStyle: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 800, loreBudget: 2500, chronicleSummaryBudget: 5000 },
  { compactStyle: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 0, loreBudget: 800, onlyPresentOrLockedCast: true, recentTextLimit: 6000, chronicleSummaryBudget: 2600 },
  { compactStyle: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 0, loreBudget: 0, onlyPresentOrLockedCast: true, recentTextLimit: 3000, chronicleSummaryBudget: 1400 },
  { compactStyle: true, dropOutline: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 0, loreBudget: 0, onlyPresentOrLockedCast: true, recentTextLimit: 1200, chronicleSummaryBudget: 700 },
  { compactStyle: true, dropOutline: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 0, loreBudget: 0, onlyPresentOrLockedCast: true, recentTextLimit: 600, chronicleSummaryBudget: 350 },
  { compactStyle: true, dropOutline: true, elsewhereBudget: 0, rulesBudget: 0, earlierEventsBudget: 0, chronicleLimit: 0, rememberedBudget: 0, loreBudget: 0, onlyPresentOrLockedCast: true, recentTextLimit: 320, chronicleSummaryBudget: 240 },
];

export function turnPrompt(manuscript: Manuscript, recent: StoryTurn[], headers: TurnHeader[], playerInput: string,
  direction: string, scene?: object, earlier: readonly StoryTrack[] = [], readTurn?: (id: string) => StoryTurn | null,
  budget?: StoryBudget, earlierHeaders: readonly TurnHeader[] = []) {
  const action = outwardQuestion(playerInput);
  const { continuity: c, head: { options } } = manuscript;
  const threshold = { linger: 1, balanced: 2, brisk: 4 }[options.pace];
  const dwell = action ? c.dwell + 1 >= threshold : c.handback > 0;
  const pace = { linger: "细品人物和现场", balanced: "自然追读", brisk: "减少重复过渡，紧凑推进" }[options.pace];
  const background = { pause: "原有远方主线暂停，只写当前活动直接带来的影响",
    natural: "世界按故事内经过的时间自然运转，消息必须有来源", active: "各方会主动行动，但只在因果触及时浮出水面" }[options.background];
  const stableSystem = [
    narrativeStyle(options),
    c.timeline ? "这是可改写的原作分支。严格限知。不凭你记得的小说补出姓名、内幕或下一幕。已知者根据动机决定是否开口。盘问要有回应，猜中仅是推测，别人只听见明确说出口的话。当前可见材料以本轮现场为界，远方变化不向玩家播报。场记另给 minutes 为本段实际经过的非负整分钟，不足一分钟填0，禁止跨越指定停笔点。" : "",
    "延续上次最后一个动作。通常讲完一个有变化的片段，按剧情自己把握详略、停顿和时间跨度。日常与大事件可互相穿插，别把长篇草草收场。",
    "严格遵守本轮控制权，分清玩家的输入、人物台词和作者自己续写的行为。优先遵循玩家当前方向。direction 是玩家亲选的长线意愿，优先于大纲和原始构想，focus 仅是眼前一步。明确改向当轮生效，原目标可以退到背景；提问、试探和单次好奇不构成改向。主角可以自主作日常决定，不能替玩家告白、誓约、选择归属、牺牲重要同伴或改换人生目标。",
    "最近原文里标为玩家接管的句子是本人意愿，其余主角言行是此前代演。玩家已拒绝的事项不可擅自改成稍后履行或换名接受。原有义务可说明后果，不替玩家重新许诺。留意限定的对象和期限，玩家后来改口时听最新原话。",
    "分清目的与手段。玩家想达成目标，不等于同意为此承担新契约、永久放弃既有权利或付出其他不可逆代价。即便他人声称只有这条路，也不能替玩家签字、默认接受或先写成既成事实。已完成的决定不重复征求同意。",
    "每个人有自己的立场、能力、信息和拒绝的权利。感情进展依靠具体行动与后果；普通交谈不速通。心理、幕后真相和作者指令不是现场人物听到的话。用自然方式接住玩家引入的人物与新规则。",
    "人物索引和世界书只提供创作依据。未登场的人不一定在场或相识，遵守具体关系、职业和知情边界。设定细化时点明关联的既有规则，不要用更短的概括替换完整档案。",
    "若上一段因玩家接管停在中途，现场以最后显示的原文为准，先在本次场记补记其中已公开的事实、人物和承诺，不推断被中断的后文。",
    "具体事实修正与不可逆变化优先于旧设定、旧图和摘要。保护已有文字，事实有新变化时另记。历史里记下的收支、数量和时限是当时的结果，现有余额及装备以最新队伍资源和刚发生的事件为准。保持伤残、所属权、队伍与资源的影响。别用失忆或奇迹偷偷复原。",
    "重要事件先在密档留真实因果，伏笔可被提前发现、错过或失效。不要提前固定处理方法与结局。",
    "时间过去，旁人能自行办事。商议的事若办成了，来路和代价要说得通。条件不够，他们会另想办法。别替玩家动用未获准的钱物。",
    background + "。节奏偏好为" + pace + "。",
    writerProtocol,
    c.timeline ? '本作场记必须另含 "minutes":0 一项，写实际经过分钟数。严格对齐本轮现场给出的钟表。不要用模糊时长跳过关键时刻。' : "",
    options.painter ? '场记可另给 cuts 数组，只有新画面已出现才记。每项如 {"line":3,"place":"抵达地点","people":["当时在场者"],"environment":true}。line 从本次你写的第 1 行起算。只填发生变化的字段。每次实际抵达写 place，人员进出写当时全体在场者（主角除外），同地可见昼夜、天气、环境显著变化写 environment=true。起身、分开等使旧姿态不再成立时只填 line。闲聊、提及地点或打算出门不切场。初抵即有重要动作时优先将 keyframe 定在能同时表现两者的行。' : "",
    options.drawing === "cinema" && options.painter
      ? "场记中增加 shots 数组，列出每次显著动作、人物表情、视角或场景改变的分镜行号，从 1 开始。相邻同景对白无需重复。" : "",
  ].filter(Boolean).join("\n");
  // 将每轮波动的驻留/抉择/输入模式提示拆入第二系统块，使稳定长规则块可在支持前缀缓存的协议上直接复用。
  const dynamicSystem = [
    dwell ? "驻留当前场景，认真接住眼前的话和动作，切勿催促、硬塞意外或擅自离开。玩家明确要求离开时立即跟随。" : "",
    c.awaiting ? "玩家正在回应重大抉择。可另提方案、追问或拒绝。只承接已表明的决定，不准把试探当成同意。" : "",
    action ? "只要玩家表达想停留、聊天或放下任务的意愿，这一轮立刻尊重。有人被直接询问时应有针对性地回应。已有时限可交接、改约或自然承担后果，不随意加压把玩家拽回任务。" : "",
    action ? "输入原文已经显示，直接从旁人或环境的后续反应写起。辨别对白、动作、心理和叙事引导，不润色重放输入。" : "玩家只点了继续故事。沿当前兴趣自然发展，别强行回归最初规划。",
  ].filter(Boolean).join("\n");
  const systemBlocks: ModelSystemBlock[] = [
    { text: stableSystem, cacheControl: "ephemeral" },
    ...(dynamicSystem ? [{ text: dynamicSystem }] : []),
  ];
  const system = systemBlocks.map(b => b.text).join("\n");
  const lookup = action === playerInput ? action : action.slice(action.search(/[“「]/u));
  const styleContext = action
    ? {
        primary: [action, manuscript.head.world.focus].filter(Boolean).join("\n"),
        secondary: recent.at(-1)?.frames.slice(-5).map(f => f.text).join("\n") ?? "",
      }
    : [manuscript.head.world.focus, ...(recent.at(-1)?.frames.slice(-5).map(f => f.text) ?? [])].filter(Boolean).join("\n");
  const buildPayload = (tier: Partial<RecordBudgets & { compactStyle?: boolean; dropOutline?: boolean }>) => {
    const limits: RecordBudgets = { ...DEFAULT_RECORD_BUDGETS, ...tier };
    const record = publicRecord(manuscript, recent, action, headers, earlier, readTurn, lookup, limits, earlierHeaders);
    const payload: Record<string, unknown> = {
      ...record,
      ...(tier.dropOutline ? { 可变规划: undefined } : {}),
      仅作者可见: c.timeline ? undefined : c.backstage, 独立导演建议: direction || undefined,
      玩家亲选方向: manuscript.head.world.direction || undefined,
      本轮现场: scene,
      核对: c.timeline ? "以最近原文里最后发生的事为准。未完的事分清谁能自行决定、哪一步还得等人点头。只认取得的证据，保留先后、否定和分寸。把授权的步骤写完，不替玩家多走一步。" : undefined,
      本次输入原文: action || undefined, 本幕时间: statedSceneTime(action),
      本轮控制权: action
        ? "本轮主角由玩家亲自扮演。输入就是主角这次所说所做的全部，除非明确要求代演，不要再写【我】的台词、替主角决定或追加主动行为。只写环境、他人的真实反应和输入直接带来的结果，停在玩家可自然接话处。他人听不到心声。玩家只提问、倾听或驻留时专注这一刻，绝不替玩家改换目标、承诺、动身或透露秘密。"
        : "交回导演。主角可自主说话、调查、行动并推进一段完整剧情，沿玩家亲选方向自然发展；新线索只提供可能，不等于同意改向。不得替玩家撤销其决定。能推进就自由推进，不刻意设置关卡或索要确认。若唯一的下一步必须承担玩家尚未选择的重大代价，写到决定之前就停下，场记用 invite=true。",
      文风: tier.dropOutline
        ? (options.writing?.extra || undefined)
        : writingGuide(
            options.writing,
            "story",
            styleContext,
            tier.compactStyle ? { includeSceneExample: false, includeTechniqueSample: false } : undefined,
          ),
      创作约定: options.style || undefined,
      推进提醒: options.style ? "动笔前核对约定中要回避的体验，不能借同伴催促、环境规则或结尾悬念变相引入。保留已成立的客观限制，必要时让人物自然找到合乎规则的替代办法。" : undefined,
      落笔: "从人物此刻最在意的事写起。让一句话、一个动作改变眼下的局面，读者已经明白的地方就收住。时间进度留给场记，结尾不用例行交代环境或旁人的状态。",
    };
    return payload;
  };
  const buildMessages = (payload: Record<string, unknown>): ModelMessage[] => {
    const allLore = Array.isArray(payload.世界书) ? (payload.世界书 as Array<{ locked?: boolean }>) : [];
    const lockedLore = allLore.filter(a => a.locked);
    const dynamicLore = allLore.filter(a => !a.locked);
    const stableBlock: Record<string, unknown> = {
      书名与主角: payload.书名与主角,
      卷次: payload.卷次,
      卷名: payload.卷名,
      ...(Array.isArray(payload.历卷编年史) && payload.历卷编年史.length ? { 历卷编年史: payload.历卷编年史 } : {}),
      ...(lockedLore.length ? { 固定世界书: lockedLore } : {}),
      ...(payload.创作约定 ? { 创作约定: payload.创作约定 } : {}),
      ...(payload.推进提醒 ? { 推进提醒: payload.推进提醒 } : {}),
    };
    const {
      书名与主角: _page,
      卷次: _volNo,
      卷名: _volTitle,
      历卷编年史: _chronicles,
      创作约定: _style,
      推进提醒: _styleHint,
      最近原文: recentProse,
      世界书: _lore,
      ...rest
    } = payload;
    const dynamicBlock: Record<string, unknown> = {
      ...rest,
      ...(dynamicLore.length ? { 世界书: dynamicLore } : {}),
    };
    const proseSection = typeof recentProse === "string" && recentProse.trim()
      ? `\n\n【最近原文】\n${recentProse}`
      : "";
    return [
      { role: "user", content: JSON.stringify(stableBlock) },
      { role: "user", content: JSON.stringify(dynamicBlock) + proseSection, source: { currentUserRequest: true } },
    ];
  };
  const tiers = budget ? ADAPTIVE_TIERS : [ADAPTIVE_TIERS[0]!];
  let chosenPayload = buildPayload(tiers[0]!);
  let chosenUser = JSON.stringify(chosenPayload);
  let chosenMessages = buildMessages(chosenPayload);
  for (let i = 0; i < tiers.length; i++) {
    if (i > 0) {
      chosenPayload = buildPayload(tiers[i]!);
      chosenUser = JSON.stringify(chosenPayload);
      chosenMessages = buildMessages(chosenPayload);
    }
    const wireText = chosenMessages.length > 1
      ? chosenMessages.map(m => m.content).join("\n")
      : chosenUser;
    if (fitsStoryBudget(system, wireText, budget) && fitsStoryBudget(system, chosenUser, budget)) break;
  }
  return { system, systemBlocks, user: chosenUser, payload: chosenPayload, messages: chosenMessages };
}

/** 长卷编年史按前、中、后分层覆盖，适配实际剩余预算并裁剪超长单条，避免小预算下漏掉卷中/卷尾或超限。 */
function stratifiedChronicleSummaries(headers: readonly TurnHeader[], charLimit: number): string[] {
  const all = headers.map(t => t.summary).filter(Boolean);
  if (!all.length || charLimit <= 0) return [];
  if (all.reduce((n, s) => n + s.length + 4, 0) <= charLimit) return all;
  const maxItemChars = Math.max(48, Math.min(280, Math.floor(charLimit / 3)));
  const trimSummary = (s: string, cap: number) =>
    s.length <= cap ? s : s.slice(0, Math.max(16, cap - 1)).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  if (all.length <= 3) {
    const per = Math.max(40, Math.floor(charLimit / all.length) - 4);
    return all.map(s => trimSummary(s, per));
  }
  const headCount = Math.max(1, Math.min(8, Math.floor(all.length * 0.2)));
  const tailCount = Math.max(1, Math.min(12, Math.floor(all.length * 0.35)));
  const middleStart = headCount;
  const middleEnd = Math.max(headCount, all.length - tailCount);
  const headIndices = Array.from({ length: headCount }, (_, i) => i);
  const tailIndices = Array.from({ length: all.length - middleEnd }, (_, i) => all.length - 1 - i);
  const middleSlots = Math.max(1, Math.min(12, middleEnd - middleStart));
  const rawMiddle: number[] = [];
  for (let k = 0; k < middleSlots && middleEnd > middleStart; k++) {
    const idx = middleStart + Math.floor(((k + 0.5) * (middleEnd - middleStart)) / middleSlots);
    if (!rawMiddle.includes(idx)) rawMiddle.push(idx);
  }
  const middleCenter = (middleStart + middleEnd - 1) / 2;
  const middleIndices = rawMiddle.slice().sort((a, b) => Math.abs(a - middleCenter) - Math.abs(b - middleCenter));
  const selected = new Map<number, string>();
  let used = 0;
  const tryAdd = (idx: number | undefined, mustFitCap?: number) => {
    if (idx === undefined || selected.has(idx)) return false;
    const raw = all[idx]!;
    const itemCap = mustFitCap ?? maxItemChars;
    const text = trimSummary(raw, Math.min(itemCap, Math.max(32, charLimit - used - 4)));
    const cost = text.length + 4;
    if (used + cost > charLimit) return false;
    selected.set(idx, text);
    used += cost;
    return true;
  };
  const maxRounds = Math.max(headIndices.length, middleIndices.length, tailIndices.length);
  for (let r = 0; r < maxRounds; r++) {
    tryAdd(tailIndices[r]);
    tryAdd(headIndices[r]);
    tryAdd(middleIndices[r]);
  }
  return [...selected.entries()].sort(([a], [b]) => a - b).map(([, text]) => text);
}

export function aidPrompt(manuscript: Manuscript, recent: StoryTurn[], headers: TurnHeader[], purpose: "ideas" | "chronicle" | "director",
  action = "", sceneBrief?: object, budget?: StoryBudget) {
  const effectiveAction = purpose === "director" ? outwardQuestion(action) : action;
  const system = purpose === "director"
    ? [
        "你只负责本次小说控拍。按当前兴趣和原文给执笔者一份简洁的内部备忘，包含现场意图、人物立场、可承接的旧事、信息差与自然停顿。尊重原地深聊和主动改向。不得代选重大决定、写正文或把计划当成事实。玩家选定目的不等于选定手段，不要让代演接受未经同意的重大代价。遵守创作约定中的节奏与禁区，避免借他人或环境施加同类压力。",
        sceneBrief ? "若提供了本轮现场裁决边界，控拍须服从其中的时间上限、停笔点、可见新见闻与查验受阻结论，不得越过边界编造线索或提前揭秘。" : "",
      ].filter(Boolean).join("\n")
    : purpose === "ideas"
      ? '给互动小说读者三种真正不同、贴合当前所知且遵守创作约定的可选行动或插话，用第一人称。不要写结果、揭秘或替人承诺。只输出 {"ideas":["...","...","..."]}。'
      : '你是卷末编年史编辑。仅根据本卷已发生的公开正文和结果，用第三人称写 300～500 字编年史。聚焦转折、新识人物、不可逆变化、阵营资源、羁绊与未尽约定，不补造结局。另拟下卷标题与不剧透的可变方向。标题不要附卷号或“第几卷”字样。只输出 {"chronicle":"...","title":"...","outline":"..."}。';

  const buildPayload = (tier: Partial<RecordBudgets & { dropOutline?: boolean }>) => {
    const limits: RecordBudgets = { ...DEFAULT_RECORD_BUDGETS, ...tier };
    const record = { ...publicRecord(manuscript, recent, effectiveAction, headers, undefined, undefined, effectiveAction, limits),
      ...(tier.dropOutline ? { 可变规划: undefined } : {}),
      创作约定: manuscript.head.options.style || undefined };
    if (purpose === "director") {
      return { ...record, 密档: manuscript.continuity.timeline ? undefined : manuscript.continuity.backstage,
        本轮现场裁决边界: sceneBrief, 输入: effectiveAction };
    }
    if (purpose === "ideas") return record;
    return { ...record, 本卷经历: stratifiedChronicleSummaries(headers, limits.chronicleSummaryBudget) };
  };
  const tiers = budget ? ADAPTIVE_TIERS : [ADAPTIVE_TIERS[0]!];
  let payload: Record<string, unknown> = buildPayload(tiers[0]!);
  let user = JSON.stringify(payload);
  for (let i = 0; i < tiers.length; i++) {
    if (i > 0) {
      payload = buildPayload(tiers[i]!);
      user = JSON.stringify(payload);
    }
    if (fitsStoryBudget(system, user, budget)) break;
  }
  return { system, user, payload };
}

// 自动场记只能补足原有档案。去掉逐句重复，容量用完时仍保留已确认的原文。
function extendRecord(before: string, extra: string | undefined, max: number): string {
  if (!extra || extra === before) return before;
  if (!before || extra.startsWith(before)) return extra.length <= max ? extra : before;
  // 比对整句，避免把「允许通行。」误认成「不允许通行。」的重复。
  const boundary = /(?<=[。？！\n])/u;
  const known = new Set(before.split(boundary).map(s => s.trim()));
  const addition = extra.split(boundary).filter(s => {
    const key = s.trim();
    if (key && known.has(key)) return false;
    known.add(key);
    return true;
  }).join("").trim();
  if (!addition || before.length + addition.length + 1 > max) return before;
  return before + "\n" + addition;
}

const commitments = /结婚|订婚|终身伴侣|生死誓约|恋人|夫妻|挚爱|海誓山盟/u;
// 仅放行纯虚词/时间副词；职业动词（当过/做过/擅长/出身等）与全部实体/身份词均须在归属本人的肯定原文句中字面出现。
const profileLinkerToken = /^(?:目前|现在|原来|其实|一直|总是|非常|有些|有点|似乎|好像|已经|曾经|曾|曾在|以前|擅长|善于|自己|他人|别人|对方|大家|人们|主角|人物|性格|身份|来历|动机|表现|显得|变得|开始|继续|保持|仍然|还是|就是|都是|也是|而且|并且|但是|不过|因为|所以|如果|虽然|然而|这个|那个|这些|那些|一个|一种|在|是|的|了|着|过|和|与|及|并|也|还|都|很|挺|较|最|更|常|多|为|于|从|把|将|给|对|向|被)$/u;
const profileNegationOrUncertain = /(?:[？?]|从未|从没|并非|并没|并未|不是|没有|(?<![沉淹出])没|未曾|绝非|不曾|否认|假的|胡说|如果|假如|要是|听说|据说|或许|可能|大概|好像|似乎|仿佛|猜|以为|怀疑|并非如此)/u;
const relativeKin = "(?:爸|妈|父亲|母亲|父|母|哥哥|姐姐|弟弟|妹妹|哥|姐|弟|妹|兄|爷|奶|叔|伯|姨|舅|姑|师父|师傅|老师|朋友|同伴|同事|上司|老板|邻居|丈夫|妻子|老婆|老公|儿子|女儿|孩子|家人|亲戚|手下|徒弟)";
const relativeSubject = new RegExp(`(?:我|本人|自己)的?${relativeKin}`, "u");
const otherRelationVerb = /(?:认识|见过|采访过?|采访|听说过|遇到过|遇见|找到|帮过|救过|找过|问过|联系过|有个|有一位|有一名|认识一位|认识一名|认识个)/u;
const selfPredicationVerb = /(?:是个?|就是|当过|做过|干过|担任过|任职|修过|擅长|善于|习惯|最顺手|出生|出身)/u;

function profileContentWords(text: string): string[] {
  const words: string[] = [];
  for (const part of zhWordSegmenter.segment(text.normalize("NFKC").toLowerCase())) {
    if (!part.isWordLike) continue;
    const token = part.segment.trim();
    if (!token || profileLinkerToken.test(token)) continue;
    if (!words.includes(token)) words.push(token);
  }
  return words;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * 仅从本轮分镜中提取“明确以目标人物为主语进行自我/本人陈述”的原文句。
 * 结构性排除：亲属主语（“我哥哥…”“秦青的哥哥…”）、涉及他人的关系宾语（“我认识一位灯塔值班员”）、他人呼语自述（“阿南：秦青，我曾当过…”）。
 */
function attributedLines(
  personName: string,
  otherNames: readonly string[],
  frames: readonly StoryFrame[],
): { positive: string[]; negated: string[]; misattributed: string[] } {
  const positive: string[] = [];
  const negated: string[] = [];
  const misattributed: string[] = [];
  const escapedName = escapeRegExp(personName);
  const vocativeSelf = new RegExp(escapedName + "[，,：:！!\\s]+(?:我|你|您|咱们|我们)", "u");
  const namedRelative = new RegExp(escapedName + "的?" + relativeKin, "u");
  for (const frame of frames) {
    const speaker = frame.speaker?.trim() ?? "";
    const isSelfSpeaker = speaker === personName;
    for (const raw of frame.text.split(/(?<=[。！？!\n])/u)) {
      const line = raw.trim();
      if (!line) continue;
      const norm = line.normalize("NFKC").toLowerCase();
      let belongs = false;
      if (isSelfSpeaker) {
        if (relativeSubject.test(line) || namedRelative.test(line) || otherNames.some(other => other && line.includes(other))) {
          misattributed.push(norm);
          continue;
        }
        if (/(?:^|[，,；;“「『\s])(?:我|本人|自己)/u.test(line) || line.includes(personName)) {
          belongs = true;
        }
      } else if (line.includes(personName)) {
        const otherSelfTalk = Boolean(speaker && speaker !== "旁白" && (vocativeSelf.test(line) || /(?:^|[，,；;“「『\s])我/u.test(line)));
        if (otherSelfTalk || relativeSubject.test(line) || namedRelative.test(line)) {
          misattributed.push(norm);
          continue;
        }
        belongs = true;
      } else if (speaker && speaker !== "旁白" && speaker !== "我" && speaker !== "主角") {
        misattributed.push(norm);
        continue;
      }
      if (!belongs) continue;
      if (profileNegationOrUncertain.test(line)) {
        negated.push(norm);
      } else if (otherRelationVerb.test(line)) {
        misattributed.push(norm);
      } else if (selfPredicationVerb.test(line)) {
        positive.push(norm);
      }
    }
  }
  return { positive, negated, misattributed };
}

function contradictsNegatedLines(
  sentence: string,
  negated: readonly string[],
  positive: readonly string[],
  misattributed: readonly string[] = [],
): boolean {
  const blockers = [...negated, ...misattributed];
  if (!blockers.length) return false;
  // 剥离泛化履历动词（含分词后的“当/做/干/担任/任职/从事/充当/身为/作为”等）计算实体词阈值，
  // 防止“我曾采访过医生。”在 learned:true 或空字段下被改写成“曾做过/担任过医生。”。
  const words = profileContentWords(sentence);
  const entityWords = words.filter(w => !/^(?:当|做|干|担任|任职|从事|充当|身为|作为|当过|做过|干过|担任过|出身|擅长|善于)$/u.test(w));
  const checkWords = entityWords.length ? entityWords : words;
  if (!checkWords.length) return false;
  const matchedPositive = positive.some(src => words.every(w => src.includes(w)));
  if (matchedPositive) return false;
  return blockers.some(line => {
    const hits = checkWords.filter(w => line.includes(w)).length;
    return hits >= Math.min(2, checkWords.length);
  });
}

/**
 * 阶段二 #7：模型漏标 learned=true 时采用严格正文归属兜底：
 * 仅允许把“同一人物本轮肯定事实句直接支撑、且整句零未证实新增实词”的新增句子追加到 identity/nature。
 */
function groundedProfileAddition(
  personName: string,
  otherNames: readonly string[],
  before: string,
  next: string,
  frames: readonly StoryFrame[],
  turnSource: () => string,
): string {
  const { positive: positiveSources, negated: negatedSources, misattributed } = attributedLines(personName, otherNames, frames);
  if (!positiveSources.length) return "";
  const normalizedBefore = before.normalize("NFKC").toLowerCase();
  const boundary = /(?<=[。？！\n])/u;
  const known = new Set(before.split(boundary).map(s => s.trim()).filter(Boolean));
  const accepted: string[] = [];
  for (const raw of next.split(boundary)) {
    const sentence = raw.trim();
    if (sentence.length < 4 || known.has(sentence) || normalizedBefore.includes(sentence.normalize("NFKC").toLowerCase())) continue;
    if (profileNegationOrUncertain.test(sentence)) continue;
    if (!summarySupported(sentence, turnSource, false)) continue;
    if (contradictsNegatedLines(sentence, negatedSources, positiveSources, misattributed)) continue;
    const novelWords = profileContentWords(sentence).filter(w => !normalizedBefore.includes(w));
    if (!novelWords.length) continue;
    // 整句所有新增实词（含职业动词如“当过”、单字身份词如“王”、新职业词如“杀手/主管”）均须在同一条归属该人物的肯定原文句中出现，零偷渡。
    const supportedByOneSource = positiveSources.some(src => novelWords.every(w => src.includes(w)));
    if (!supportedByOneSource) continue;
    known.add(sentence);
    accepted.push(sentence);
  }
  return accepted.join("");
}

function filterLearnedAgainstNegation(
  personName: string,
  otherNames: readonly string[],
  before: string,
  next: string,
  frames: readonly StoryFrame[],
): string {
  if (!frames.length) return next;
  const { positive, negated, misattributed } = attributedLines(personName, otherNames, frames);
  if (!negated.length && !misattributed.length) return next;
  const boundary = /(?<=[。？！\n])/u;
  const kept = next.split(boundary).filter(raw => {
    const sentence = raw.trim();
    if (!sentence) return false;
    if (before.includes(sentence)) return true;
    return !contradictsNegatedLines(sentence, negated, positive, misattributed);
  });
  return kept.join("").trim();
}

function updateWorld(world: StoryWorld, patch: StoryPatch, frames: StoryFrame[], action: string, revised: Set<string>): StoryWorld {
  const people = new Map(world.people.map(p => [p.name, { ...p }]));
  if (patch.present) {
    for (const person of people.values()) person.present = patch.present.includes(person.name);
  }
  const appeared = new Set(frames.map(f => f.speaker).filter(name => name && name !== "我" && name !== "主角"));
  const turnEvidence = frames.map(f => f.speaker && f.speaker !== "旁白" ? `[${f.speaker}]: ${f.text}` : f.text).join("\n");
  const turnSource = () => turnEvidence;
  const allNames = [...new Set([...world.people.map(p => p.name), ...appeared])];
  for (const item of patch.people) {
    const old = people.get(item.name);
    const changed = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined && value !== ""));
    const candidate = character.parse({
      ...old,
      ...changed,
      locked: old?.locked ?? false,
      ...(old?.lockedFields?.length ? { lockedFields: old.lockedFields } : {}),
    });
    const present = patch.present?.includes(item.name) ?? item.present ?? (appeared.has(item.name) || !!old?.present);
    if (old?.locked) {
      people.set(item.name, { ...old, present });
      continue;
    }
    if (old) {
      // 阶段二 #7：按字段级保护保留用户手改过的字段，未锁定的动态字段（现状/关系/共同经历等）继续随剧情演进。
      for (const field of characterLockedFields) {
        if (isCharacterFieldLocked(old, field)) candidate[field] = old[field];
      }
      // 重述身份或一时姿势不能缩写人物小传。空白项允许首次填入（仍受原文否定拦截），明确的形象更替按当前版本保存。
      const otherNames = allNames.filter(name => name !== item.name);
      for (const field of ["identity", "nature", "appearance"] as const) {
        if (isCharacterFieldLocked(old, field)) continue;
        if (!old[field]) {
          if (field !== "appearance" && candidate[field]) {
            candidate[field] = filterLearnedAgainstNegation(item.name, otherNames, "", candidate[field], frames);
          }
          continue;
        }
        if (field === "appearance" && (patch.visualChange ||
            patch.facts.some(f => f.subject === item.name && !revised.has(f.subject)))) continue;
        if (item.learned) {
          const safeLearned = item[field]
            ? filterLearnedAgainstNegation(item.name, otherNames, old[field], item[field], frames)
            : "";
          candidate[field] = safeLearned ? extendRecord(old[field], safeLearned, 3000) : old[field];
        } else if (field !== "appearance" && item[field] && item[field] !== old[field]) {
          const grounded = groundedProfileAddition(item.name, otherNames, old[field], item[field], frames, turnSource);
          candidate[field] = grounded ? extendRecord(old[field], grounded, 3000) : old[field];
        } else {
          candidate[field] = old[field];
        }
      }
    }
    if (!isCharacterFieldLocked(candidate, "bond") && candidate.bond !== old?.bond &&
        (!item.evidence || (commitments.test(candidate.bond) && (!old?.evidence || !action)))) {
      candidate.bond = old?.bond ?? "初识";
      // 未成立的关系与其依据一同退回，防止下一次把这次驳回当作已有进展。
      if (!isCharacterFieldLocked(candidate, "evidence")) candidate.evidence = old?.evidence ?? "";
    }
    people.set(item.name, { ...candidate, present });
  }
  // 明确在场但没有台词的新人物也可能参与本段行动。只补正文已出现的名字，不从内部名单引入隐情。
  for (const name of patch.present ?? []) {
    if (name === "我" || name === "主角" || name === "旁白" || people.has(name) || appeared.has(name)) continue;
    if (frames.some(f => f.text.includes(name))) people.set(name, character.parse({ name }));
  }
  for (const speaker of appeared) {
    // 有明确在场名单时，未登记的临时台词标签可能只是同一人的称呼，不能凭它凭空创建第二份档案。
    if (!people.has(speaker) && (!patch.present || patch.present.includes(speaker))) {
      people.set(speaker, character.parse({ name: speaker, bond: "初识" }));
    }
  }
  const lore = new Map(world.lore.map(entry => [entry.title, entry]));
  for (const next of patch.lore) {
    const prior = lore.get(next.title);
    if (prior?.locked) continue;
    const text = extendRecord(prior?.text ?? "", next.text, 8000);
    if (prior?.text === text) continue;
    const keywords = [...new Set([...(prior?.keywords ?? []), ...(next.keywords ?? [])])].slice(0, 16);
    lore.set(next.title, revisedArticle(prior, { ...next, category: prior?.category || next.category, text,
      ...(keywords.length && { keywords }), locked: false }));
  }
  const facts = [...world.facts];
  for (const fact of patch.facts) {
    if (revised.has(fact.subject) || facts.some(f => f.subject === fact.subject && f.detail === fact.detail)) continue;
    facts.push(fact);
  }
  const result = storyWorld.safeParse({
    ...world, people: [...people.values()], lore: [...lore.values()], facts,
    clock: patch.clock || world.clock, visual: patch.visual || world.visual, party: patch.party || world.party,
    place: patch.arrival === 0 && world.place ? world.place : patch.place || world.place,
    summary: patch.summary || world.summary, background: patch.background || world.background,
    // choose/interest 须经 statedDirection 核验后才在 evolve 中更新焦点，禁止经由空 focus 旁路绕过方向校验。
    focus: world.focus || ((patch.intent === "choose" || patch.intent === "interest") ? "" : patch.focus || ""),
  });
  if (!result.success) throw new AppError(409, "STORY_WORLD_LIMIT", "本轮状态超出设定容量，原稿未变。");
  return result.data;
}

/** 同一次发布只产生一份场记。用保留下来的正文核对，不让摘要、幕后计划和被截掉的原稿相互作证。 */
export function groundStoryNotes(world: StoryWorld, recent: readonly StoryTurn[], frames: readonly StoryFrame[], patch: StoryPatch,
  previousMemory = ""): StoryPatch {
  const next = { ...patch };
  let evidence: string | undefined;
  const line = (f: StoryFrame) => f.speaker && f.speaker !== "旁白" ? `[${f.speaker}]: ${f.text}` : f.text;
  const source = () => evidence ??= [
    tailWithinFrames(recent.flatMap(t => t.frames.map(line)), recentTextLimit),
    ...frames.map(line), world.party, ...world.facts.map(f => f.detail),
  ].join("\n");
  const turnText = frames.map(line).join("\n");
  const derived = derivedBalances(world.party, turnText);
  if (!summarySupported(next.beat, source, false, derived)) {
    // 保留一条完整原文与说话人，不能把独白改成旁白事实，也不从句中截掉否定词。
    const frame = frames.find(f => f.speaker !== "我" && f.text.trim() && f.text.length <= 280);
    next.beat = frame ? (frame.speaker ? frame.speaker + "：" : "") + frame.text : "本段经过见原文";
  }
  // 现状不能静默退回上一轮。长时记忆则要保留旧约，不能拿一条现场片段整份替换。
  // 仅原字段中逐句未变的记录可沿用既有计量。金额相同但换了人或行为仍须查原件。
  const checked = (value: string, previous: string, allowDerived?: readonly DerivedBalance[]) =>
    summarySupported(value, source, false, allowDerived) ? value :
      supportedSentences(value, (part, unchanged) => summarySupported(part, source, unchanged, allowDerived), previous);
  if (next.summary) next.summary = checked(next.summary, world.summary, derived) || next.beat;
  // 队伍与余额是完整快照，允许经确定性算术核验的合理余量（如 100 - 30 = 70），仍拦截无据数字与矛盾收支。
  if (next.party && next.party !== world.party) {
    if (!summarySupported(next.party, source, false, derived)) delete next.party;
  }
  if (next.memory) {
    const memory = checked(next.memory, previousMemory);
    if (memory) next.memory = memory;
    else delete next.memory;
  }
  // 永久变化和关系依据也会在下一次建场时出现，不能从别的字段把被驳回的断言重新写回去。
  next.facts = patch.facts.filter(f => summarySupported(f.detail, source));
  next.people = patch.people.map(person => {
    const change = { ...person };
    if (change.evidence && !summarySupported(change.evidence, source)) delete change.evidence;
    if (change.condition && !summarySupported(change.condition, source)) delete change.condition;
    return change;
  });
  return next;
}

const directionNegation = /(?:绝不|决不|才不|再也不|从没|从未|并不|并非|并?不(?:会|要|想|愿|能|打算|准备|去|来|做|接受|答应|同意)|无意|拒绝|反对|否认|勿|未(?:曾|答应|同意|决定|打算|准备)|没(?:有|答应|同意|决定|打算|准备|想过|说要|说会)|(?:^|[，,；;。！？!?\s你我他她请就都再也]|千万|一定|绝对|最好|还是)别(?![的致墅扭人处样]))/u;
const directionPostNegation = /(?:绝不|决不|并不|并非|从没|从未|未(?:曾|答应|同意|决定|打算|准备)|没(?:有|答应|同意|决定|打算|准备|想)|并?不(?:会|要|想|愿|能|打算|准备|答应|同意|去|来|做|接受)|反对|拒绝|否认|算了|再说|不行|不可以|不可能)/u;
const directionConditional = /(?:如果|假如|要是|假设|万一|除非|据说|听说|等[^。！？!?\n；;]{1,24}(?:再|才|以后|之后|后)|待[^。！？!?\n；;]{1,18}(?:再|才)|先[^。！？!?\n；;]{1,16}再|看(?:情况|天气|结果)[^。！？!?\n；;]{0,8}再)/u;
const reportedSpeechBefore = /(?:^|[，,；;。！？!?\n\s])(?!我(?:说|道|问|提议|建议))[\p{Script=Han}]{1,6}(?:说|道|问|让|叫|要|提议|建议|催|劝)[：:，,]?\s*[“「『"]/u;
const otherPersonSaid = /(?:^|[，,；;。！？!?\n\s])(?:[他她旁人别人]|(?!我)[\p{Script=Han}]{2,4})说[，,：:]?/u;
const immediateAim = /现在|立刻|马上|立即|立刻出发|马上去|现在去/u;
const deferredClause = /以后|改天|明天|稍后|回头|等[^。！？!?\n；;]{1,24}(?:再|才|以后|之后|后)|待[^。！？!?\n；;]{1,18}(?:再|才)/u;
const directionNonIntentional = /(?:没想好|还没想好|没决定好|拿不定主意|不确定|还没定|不知道要不要|再想想|再考虑|(?:在|正|正在)考虑|想一想|想想看|琢磨着?要不要|还在犹豫|先看看情况|(?:只|就)是(?:问问|随便说说|开个玩笑|顺口一提|好奇))/u;

// 场记可能只摘出征询、假设、延后条件、他人转述、犹豫无意向或前后置否定中的片段。必须按引文所在完整句核对方向授权，防止误劫持长期方向。
function statedDirection(action: string, quote: string, aim = "") {
  if (/[?？]/u.test(quote)) return false;
  for (let i = action.indexOf(quote); i !== -1; i = action.indexOf(quote, i + quote.length)) {
    const tail = action.slice(i);
    if (/^[^。！？!?\n]*[?？]/u.test(tail)) continue;
    const beforeAll = action.slice(0, i);
    const sentenceBefore = beforeAll.split(/[。！？!?\n；;]/u).at(-1) ?? "";
    const sentenceRest = tail.split(/[。！？!?\n；;]/u)[0] ?? quote;
    const sentenceAfter = sentenceRest.slice(quote.length);
    const fullSentence = sentenceBefore + sentenceRest;
    const speechContext = sentenceBefore + quote;
    if (directionConditional.test(speechContext)) continue;
    if (directionNonIntentional.test(fullSentence)) continue;
    if (immediateAim.test(aim) && deferredClause.test(fullSentence)) continue;
    // 任意他人（含具体人名或代词）转述/引号中的语句不能升级为玩家本人的长期选择，即使整句作为 intentQuote 也不放行；玩家本人“我说：…”不受误杀。
    if (reportedSpeechBefore.test(speechContext)) continue;
    if (otherPersonSaid.test(speechContext)) continue;
    // 同时核对引文前的局部否定与引文后的后置否定（如“去钟楼这件事我不同意”）。
    const clauseBefore = beforeAll.split(/[，,；;。！？!?\n]/u).at(-1) ?? "";
    if (directionNegation.test(clauseBefore + quote)) continue;
    if (directionPostNegation.test(sentenceAfter)) continue;
    return true;
  }
  return false;
}

// 必须带明确了结/变更动词，排除非了结状态变化、条件假设、问句、否定、未来承诺/计划（Codex M8-1）。
const continuityResolutionCue = /(?:如约|兑现|完成了?|了结|结束|解开|揭露|揭晓|真相大白|取消|作废|放弃|改为|改成|换成|不再|归还|还清|结清|解决|散队|解散|失效|错过|打破|澄清|化解|已(?:经)?(?:完成|兑现|归还|还清|结清|交还|交接|揭露|揭晓|取消|作废|解决|问过|见过|办妥|付清|收回|拿到|送达|谈妥|了结|结束))/u;
const continuityConditionalCue = /(?:如果|假如|要是|万一|除非|等[^。！？!?\n]{1,16}(?:再|才|就|后)|若)/u;
const continuityQuestionCue = /[？?]|(?:吗|呢)[。！!]?$|能否|能不能|可不可以|是否/u;
const continuityNegatedOrFutureCue = /(?:没|没有|未|未曾|不曾|尚未|还没|还未|并未|并没|并非|并不是|绝非|不是|远未|远没|谈不上|算不上|绝不|不会|不想|不愿|不打算|不能|无法|暂不|先不|别|勿|差一?点(?:儿)?|险些|几乎|快要|将要|正要|刚要|刚想).{0,10}(?:还|交|归|结|清|完成|解决|兑现|结束|取消|放弃|作废|揭|破|查|找到|拿|拿到|送|签|修|付|买|办|处理)|(?:以为|误以为|原以为|还以为|本以为|错以为)|(?:还|还清|归还|付清)了?(?:一部分|部分|一半|少部分|一点|一些|半数)|(?:其实|实际上|事实上|结果|然而|但是|但|不过|可惜|却)[^。！？!?\n]{0,12}(?:还差|还欠|仍欠|尚欠|没还|未还|没清|未清|不够|不足|差)|(?:还差|还欠|仍欠|尚欠|尚余|余欠)\s*[\d一二三四五六七八九十两百千万]|(?:明天|明日|后天|下周|下星期|下月|下个月|明年|来年|后年|月底|年底|改天|改日|待会|回头|稍后|以后|将来|之前|以前|准备|打算|计划|将会|会|想|想要|要|必须|得|答应|承诺|保证|说好|约好|发誓|希望|争取|尽力|试着|再去|再还|再交|再结|再办|再修|再找|再给|再签|要还|要交|要去)[^，,。！？!?\n]{0,16}(?:还清|结清|归还|交还|交接|完成|解决|兑现|付清|办妥|还钱|还债|还账)|(?:明天|明日|后天|下周|下星期|下月|下个月|明年|来年|后年|改天|改日|待会|回头|稍后|以后|将来|准备|打算|计划|将会|再去|再还|再交|再结|再办|再修|再找|再给|再签|要还|要交|要去)/u;
const continuityGenericToken = /^(?:约定|承诺|答应|交接|密档|暗线|旧事|记事|事项|事情|问题|情况|线索|消息|以后|之前|后来|当时|目前|现在|已经|曾经|另有|还有|仍然|还是|尚未|未了|未能|依然|继续|必须|需要|打算|准备|记得|开始|可能|似乎|好像|因为|所以|但是|不过|如果|虽然|然而|一个|一次|这个|那个|这些|那些|自己|他人|别人|对方|大家|主角|明天|明日|今天|今日|昨天|昨日|后天|前天|上午|下午|晚上|今晚|明晚|下周|下月|周一|周二|周三|周四|周五|周六|周日|周末)$/u;
// 通用交接/了结动词不能在缺乏共同核心客体（如“账本”vs“钥匙”或单字“书”vs“伞”）时单独触发旧约覆盖（Codex M8-1）。
const continuityGenericActionVerb = /^(?:交还|交接|归还|还给|交付|送达|完成|结束|解决|兑现|取消|放弃|作废|答应|约定|处理|办妥|拿到|收回|买|修|借|给)$/u;
const singleCharNonObject = /^[我你他她它咱这那的得地了着过已刚正将未没不也很再就才都要会能可向给把被为于从到在和与跟交还归清结买卖修借拿送带找问看听说做去来]$/u;
const debtOldCue = /(?:还钱|欠钱|欠款|欠债|债款|赊账|船钱|借款|借的钱|欠.{0,6}(?:元|块|两|文|钱))/u;
// 财务清偿须具备严格时间完成态（前缀“已/刚/终于/总算/如约”或完成后缀“了/完”），绝不把“彻底/全部”当完成态放行未来意向（Codex M8-1）。
const debtResolvedCue = /(?:(?:已(?:经)?|刚(?:刚)?|终于|总算|如约)(?:彻底|全部|完全)?(?:还清|归还|结清|付清|还)|(?:还清|归还|结清|付清)(?:了|完|完毕)).{0,10}(?:欠款|钱|债|账|船钱|借款|元|块|两|文)|(?:已(?:经)?|刚(?:刚)?|终于|总算|如约)(?:彻底|全部|完全)?还.{0,2}(?:清|完)/u;
const namedActorPattern = /(?:[小老阿][\p{Script=Han}]|(?:船长|站长|馆长|老板|师傅|掌柜|雇主|医生|队长|车长|房东)|(?:(?<![\p{Script=Han}])|(?<=[与和跟向给找替让把对]))(?:(?![已刚正将要未没不与和跟在到向给把被对欠还清归结付借交的了着过看听确认知说想问让叫替帮])[\p{Script=Han}]){2,3}(?=(?:已|已经|刚|刚刚|终于|总算|如约|在[\p{Script=Han}]{1,6}|向(?:[小老阿][\p{Script=Han}]|我|[\p{Script=Han}]{2,3})|给(?:[小老阿][\p{Script=Han}]|我|[\p{Script=Han}]{2,3})|正|正在|明天|明日|今天|今日|今晚|周五|周末|初[一二三四五六七八九十])?(?:答应|约定|交还|交接|欠|还清|归还|结清|付清|说|买|修|借|帮|给))|(?<=欠|还清|还给|交给|借给|付给)(?:(?![已刚正将要未没不向给在到欠还清归结付借交的了着过一二三四五六七八九十两百千万亿多少])[\p{Script=Han}]){2,3}(?=[一二三四五六七八九十两百千万\d元块钱]|的|欠款|船钱|账|$))/gu;
const nonActorWord = /^(?:如果|假如|要是|明天|今天|昨日|明日|初[一二三四五六七八九十]|两百|一百|欠款|船钱|账本|钥匙|钱|东西|事情|什么|怎么|这里|那里|终于|总算|如约|已经|刚刚|彻底|全部)$/u;
const inlineStampPrefix = /^\[第\d+段[^\]]*\]\s*/u;
const prepositionalLocationPhrase = /在[\p{Script=Han}]{1,6}(?=(?:已|已经|刚|终于|如约|明天|明日|今天|和|与|跟|向|给|把)?(?:交还|交接|归还|还给|交付|送达|还清|结清|买|修|借|拿|找|签|见|问|谈))/gu;

interface DebtRoles {
  debtor?: string;
  payer?: string;
}

interface ContinuityEntryMeta {
  raw: string;
  norm: string;
  strippedNorm: string;
  tokens: string[];
  objectTokens: string[];
  tokenSet: Set<string>;
  actors: Set<string>;
  debtRoles: DebtRoles;
  hasResolution: boolean;
}

const debtAllowedAdverbTail = /(?:已(?:经)?|刚(?:刚)?|终于|总算|如约|彻底|全部|完全|亲自|当面|按时|提前|今天|今日|昨晚|昨天|刚才)$/u;
const debtAllowedRecipientTail = /(?:向|给)(?:我|你|他|她|[小老阿][\p{Script=Han}]|(?:(?![已刚正将要未没不向给在到把欠还清归结付借交的了着过看听确认知说想问让叫替帮])[\p{Script=Han}]){2,3})$/u;
const debtAllowedLocationTail = /在(?:(?![向给在到把欠还清归结付借交的了着过])[\p{Script=Han}]){1,6}$/u;
const debtAllowedBaTail = /把[^，,。！？!?\n把]{1,8}$/u;

function extractDebtRoles(text: string): DebtRoles {
  const cleaned = text.replace(inlineStampPrefix, "").trim();
  const roles: DebtRoles = {};
  const oweMatch = /(我|[小老阿][\p{Script=Han}]|(?:(?<![\p{Script=Han}])(?:(?![已刚正将要未没不向给在到把欠还清归结付借交的了着过])[\p{Script=Han}]){2,3}))(?:之前|以前|曾|还)?欠/u.exec(cleaned);
  if (oweMatch?.[1] && !nonActorWord.test(oweMatch[1])) {
    roles.debtor = oweMatch[1];
  } else if (/^我(?:答应|承诺|明天|明日|要).{0,4}还钱/u.test(cleaned)) {
    roles.debtor = "我";
  }
  // 从清偿动词向左剥离合法修饰语（时态副词/向某人/在某地/把某物），仅提取紧邻支配清偿动词的实际付款人，
  // 防止贪婪吞字（“秦青向”）及跨越感知/转述动词把观察者（“小王确认小李已还清”“我看着秦青还清”）误认为付款人（Codex M8-1）。
  const repayMatch = /(?:还清|归还|结清|付清|已还)/u.exec(cleaned);
  if (repayMatch) {
    let prefix = (cleaned.slice(0, repayMatch.index).split(/[，,；;。！？!?\n]/u).at(-1) ?? "").trim();
    let changed = true;
    while (changed && prefix) {
      changed = false;
      for (const tail of [debtAllowedAdverbTail, debtAllowedRecipientTail, debtAllowedLocationTail, debtAllowedBaTail]) {
        const next = prefix.replace(tail, "").trim();
        if (next !== prefix) {
          prefix = next;
          changed = true;
        }
      }
    }
    const directPayer = /(?:[小老阿][\p{Script=Han}]|(?:船长|站长|馆长|老板|师傅|掌柜|雇主|医生|队长|车长|房东)|我)$/u.exec(prefix);
    const namedPayer = directPayer
      ? directPayer[0]
      : /(?:^|确认|看着|看到|看见|见到|听着|听说|得知|发现|知道|觉得|以为|相信|让|叫|等|催|帮|替)((?:(?![已刚正将要未没不向给在到把欠还清归结付借交的了着过看听确认知说想问让叫替帮])[\p{Script=Han}]){2,3})$/u.exec(prefix)?.[1];
    if (namedPayer && !nonActorWord.test(namedPayer)) {
      roles.payer = namedPayer;
    }
  }
  return roles;
}

function splitContinuityItems(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split(/\n+/u)) {
    const cleanLine = line.replace(/^\s*(?:[-•*·]|\d+[.、)])\s*/u, "").trim();
    if (!cleanLine) continue;
    for (const part of cleanLine.split(/(?<=[。！？!?；;])/u)) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return items;
}

function continuityTokens(text: string): { tokens: string[]; objectCandidates: string[]; singleCharNouns: string[] } {
  const stripped = text.replace(inlineStampPrefix, "");
  const words = profileContentWords(stripped).filter(w => !continuityGenericToken.test(w));
  const multi = words.filter(w => w.length >= 2);
  // 剔除介词地点短语（如“在码头/在北渡口”）后再提取核心客体词，避免同地点不同客体（“在码头交还账本”vs“在码头交还钥匙”）误覆盖（Codex M8-1）。
  const withoutLocations = stripped.replace(prepositionalLocationPhrase, "");
  const locFreeWords = profileContentWords(withoutLocations).filter(w => !continuityGenericToken.test(w));
  const objectCandidates = locFreeWords.filter(w => w.length >= 2);
  // 兼容极短中文动宾记事（如“明日问账”会被分词为 ["明日","问","账"]），把相邻单字实词拼成二字动宾词供体貌拆分匹配。
  const pairs: string[] = [];
  const singleCharNouns: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const a = words[i]!;
    if (/^\p{Script=Han}$/u.test(a)) {
      const b = words[i + 1];
      if (b && /^\p{Script=Han}$/u.test(b)) {
        const pair = a + b;
        if (!multi.includes(pair) && !pairs.includes(pair)) pairs.push(pair);
      }
    }
  }
  for (const w of locFreeWords) {
    if (/^\p{Script=Han}$/u.test(w) && !singleCharNonObject.test(w) && !singleCharNouns.includes(w)) {
      singleCharNouns.push(w);
    }
  }
  return { tokens: [...multi, ...pairs], objectCandidates: [...objectCandidates, ...pairs], singleCharNouns };
}

function extractActors(text: string): Set<string> {
  const actors = new Set<string>();
  const cleaned = text.replace(inlineStampPrefix, "");
  for (const m of cleaned.matchAll(namedActorPattern)) {
    const name = m[0]?.trim();
    if (name && !continuityGenericToken.test(name) && !nonActorWord.test(name)) {
      actors.add(name);
    }
  }
  return actors;
}

function normalizeContinuityKey(raw: string): string {
  return raw
    .replace(inlineStampPrefix, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[。！？!?；;，,\s]+/gu, "");
}

function buildContinuityMeta(raw: string): ContinuityEntryMeta {
  const norm = normalizeContinuityKey(raw);
  // 预计算剥离体貌助词后的字符串，使“问账”与“问过账”在 O(1) 哈希索引中直接命中，零正则回扫（Codex M8-3）。
  const strippedNorm = norm.replace(/[了过完清妥好着到得下住掉开上]/gu, "");
  const { tokens, objectCandidates, singleCharNouns } = continuityTokens(raw);
  const actors = extractActors(raw);
  const multiObjectTokens = objectCandidates.filter(t => !actors.has(t) && !continuityGenericActionVerb.test(t));
  const objectTokens = multiObjectTokens.length > 0
    ? multiObjectTokens
    : singleCharNouns.filter(ch => !actors.has(ch));
  return {
    raw,
    norm,
    strippedNorm,
    tokens,
    objectTokens,
    tokenSet: new Set([...tokens, ...objectTokens]),
    actors,
    debtRoles: extractDebtRoles(raw),
    hasResolution:
      continuityResolutionCue.test(raw) &&
      !continuityConditionalCue.test(raw) &&
      !continuityQuestionCue.test(raw) &&
      !continuityNegatedOrFutureCue.test(raw),
  };
}

function actorsConflict(oldActors: ReadonlySet<string>, newActors: ReadonlySet<string>): boolean {
  if (!oldActors.size || !newActors.size) return false;
  // 1) 若新记录引入了旧约中不存在的新参与者（如“小王欠小李”vs“小王已还清小陈”），绝不跨主体覆盖（Codex M8-1）。
  for (const a of newActors) {
    if (!oldActors.has(a)) return true;
  }
  // 2) 且两者必须至少共享一个参与者（允许“船长另有雇主”被子集“雇主身份已揭露”正常了结）。
  for (const a of oldActors) {
    if (newActors.has(a)) return false;
  }
  return true;
}

function continuityTokenMatches(token: string, newMeta: ContinuityEntryMeta): boolean {
  if (newMeta.tokenSet.has(token) || newMeta.norm.includes(token)) return true;
  if (/^\p{Script=Han}{2}$/u.test(token) && newMeta.strippedNorm.includes(token)) return true;
  return false;
}

function itemSupersededBy(oldMeta: ContinuityEntryMeta, newMeta: ContinuityEntryMeta): boolean {
  if (!oldMeta.norm || !newMeta.norm) return false;
  // 1) 精确去重或完全包含
  if (newMeta.norm === oldMeta.norm || newMeta.norm.includes(oldMeta.norm)) return true;
  // 2) 非了结/非变更陈述（含条件假设、问句、否定与未来承诺/计划）一律不做模糊替换（Codex M8-1）。
  if (!newMeta.hasResolution) return false;
  // 3) 跨主体冲突保护：旧约全部指名参与者须匹配（小王欠小李绝不被小王还清小陈覆盖，Codex M8-1）。
  if (actorsConflict(oldMeta.actors, newMeta.actors)) return false;
  // 4) 财务债务采用独立专用分支（绝不回退到通用词元重叠），要求明确完成态且核对债务方向（Codex M8-1）
  if (debtOldCue.test(oldMeta.raw)) {
    if (!debtResolvedCue.test(newMeta.raw)) return false;
    if (oldMeta.debtRoles.debtor && newMeta.debtRoles.payer && oldMeta.debtRoles.debtor !== newMeta.debtRoles.payer) {
      return false;
    }
    if (oldMeta.debtRoles.debtor && !newMeta.debtRoles.payer) {
      // 指名第三方债务人缺少付款人或“我欠…”遇到仅点名他人的清偿，保守保留旧债。
      if (oldMeta.debtRoles.debtor !== "我" || newMeta.actors.size > 0) return false;
    }
    if (oldMeta.actors.size > 0 && ![...oldMeta.actors].every(a => newMeta.norm.includes(a))) return false;
    return true;
  }
  if (!oldMeta.tokens.length) return false;
  // 5) 非债务旧约必须至少命中 1 个实质性非地点客体/主题词（含单字宾语如“书”vs“伞”，排除同地点不同客体误删，Codex M8-1）。
  if (oldMeta.objectTokens.length > 0 && !oldMeta.objectTokens.some(t => continuityTokenMatches(t, newMeta))) {
    return false;
  }
  const overlap = oldMeta.tokens.filter(t => continuityTokenMatches(t, newMeta));
  if (!overlap.length) return false;
  if (overlap.length === oldMeta.tokens.length) return true;
  if (overlap.length >= 2 && overlap.length / oldMeta.tokens.length >= 0.5) return true;
  if (oldMeta.tokens.length <= 2 && overlap.length >= 1) return true;
  return false;
}

function joinContinuityItems(items: readonly string[]): string {
  let out = "";
  for (const item of items) {
    if (!out) {
      out = item;
      continue;
    }
    out += /[。！？!?；;]$/u.test(out) && items.length > 24 ? item : `\n${item}`;
  }
  return out;
}

function clampSingleContinuityItem(item: string, max: number): string {
  if (max <= 0) return "";
  if (item.length <= max) return item;
  const clipped = excerptWithStance(item, max).text;
  if (clipped.length <= max) return clipped;
  return item.slice(0, max);
}

function fitWholeContinuityItems(items: readonly string[], max: number): string {
  if (!items.length || max <= 0) return "";
  const joined = joinContinuityItems(items);
  if (joined.length <= max) return joined;
  // 按实际拼接后长度从新到旧逐条装入并校验最终结果 <= max，彻底杜绝估算偏差导致越界（Codex M8-3）。
  const compact = items.length > 24;
  const kept: string[] = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const sep = kept.length ? (compact && /[。！？!?；;]$/u.test(item) ? 0 : 1) : 0;
    if (used + item.length + sep <= max) {
      kept.unshift(item);
      used += item.length + sep;
    } else if (!kept.length) {
      kept.unshift(clampSingleContinuityItem(item, max));
      break;
    } else {
      break;
    }
  }
  let result = joinContinuityItems(kept);
  while (result.length > max && kept.length > 1) {
    kept.shift();
    result = joinContinuityItems(kept);
  }
  if (result.length > max) return clampSingleContinuityItem(result, max);
  return result;
}

function dedupeContinuityKeepLatest(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const keptReversed: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const key = normalizeContinuityKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keptReversed.push(item);
  }
  return keptReversed.reverse();
}

/**
 * 阶段三 #8：增量合并 memory / backstage（去重 + 线性独立索引无笛卡尔积 + 严格 <= max 完整条目裁剪）。
 */
export function mergeContinuityNotes(
  before: string,
  incoming: string | undefined,
  max = 3000,
  options?: { priorRelativeStamp?: string },
): string {
  const clampRaw = (text: string): string =>
    text.length <= max ? text : fitWholeContinuityItems(splitContinuityItems(text), max);
  const prev = before.trim();
  const next = incoming?.trim() ?? "";
  if (!next || next === prev) return clampRaw(before);
  if (!prev) return fitWholeContinuityItems(dedupeContinuityKeepLatest(splitContinuityItems(next)), max);
  const stampOldRelative = Boolean(options?.priorRelativeStamp && relativeTimeCue.test(next));
  // 若新旧均含相对时间，即使模型原样重复旧约并追加新记事也不得提前返回，须为旧相对时间条目补齐原段锚点（Codex M8-2）。
  if (next.includes(prev) && !(stampOldRelative && relativeTimeCue.test(prev))) {
    return fitWholeContinuityItems(dedupeContinuityKeepLatest(splitContinuityItems(next)), max);
  }

  // 先按归一化文本去重（保最新）再分词建索引，重复条目在 O(N) 阶段直接折叠，避免重复触发 Intl.Segmenter。
  const oldMetas = dedupeContinuityKeepLatest(splitContinuityItems(prev)).map(buildContinuityMeta);
  const newMetas = dedupeContinuityKeepLatest(splitContinuityItems(next)).map(buildContinuityMeta);
  if (!oldMetas.length || !newMetas.length) {
    return clampRaw(next || prev);
  }

  // 独立线性索引（绝不构建 actor × token 笛卡尔积）：单条含 800 参与者仍在 < 10ms 完成（Codex M8-3）。
  const newExactNorms = new Set(newMetas.map(m => m.norm));
  const tokenIndex = new Map<string, number[]>();
  const actorIndex = new Map<string, number[]>();
  const unnamedResolutionIndices: number[] = [];
  const manyActorResolutionIndices: number[] = [];
  const actorDebtIndex = new Map<string, number[]>();
  const allDebtIndices: number[] = [];
  const pushIndex = (map: Map<string, number[]>, key: string, idx: number) => {
    const list = map.get(key);
    if (list) {
      if (list.at(-1) !== idx) list.push(idx);
    } else {
      map.set(key, [idx]);
    }
  };
  newMetas.forEach((meta, idx) => {
    if (!meta.hasResolution) return;
    if (debtResolvedCue.test(meta.raw)) {
      allDebtIndices.push(idx);
      if (meta.actors.size <= 16) {
        for (const actor of meta.actors) pushIndex(actorDebtIndex, actor, idx);
      }
    }
    if (meta.actors.size === 0) {
      unnamedResolutionIndices.push(idx);
    } else if (meta.actors.size <= 16) {
      for (const actor of meta.actors) pushIndex(actorIndex, actor, idx);
    } else {
      manyActorResolutionIndices.push(idx);
    }
    const keys = new Set<string>((meta.objectTokens.length ? meta.objectTokens : meta.tokens).slice(0, 24));
    // 同步索引短条目剥离体貌助词后的二字滑动片，O(1) 支持“问账”匹配“问过账”而不做全表扫描。
    if (meta.strippedNorm.length <= 48) {
      const chars = Array.from(meta.strippedNorm);
      for (let k = 0; k + 1 < chars.length; k++) {
        const bi = chars[k]! + chars[k + 1]!;
        if (/^\p{Script=Han}{2}$/u.test(bi)) keys.add(bi);
      }
    }
    for (const key of keys) pushIndex(tokenIndex, key, idx);
  });

  const stampedNewByNorm = new Map<string, string>();
  const survivingOld: string[] = [];
  for (const oldMeta of oldMetas) {
    if (newExactNorms.has(oldMeta.norm)) {
      // 若旧条目已带原段锚点（如第三轮再次抄录“[第2段末...] 明天去医院复查。”），直接保留原带锚点版本避免生成无锚点副本（Codex M8-2）。
      if (inlineStampPrefix.test(oldMeta.raw)) {
        stampedNewByNorm.set(oldMeta.norm, oldMeta.raw);
      } else if (stampOldRelative && relativeTimeCue.test(oldMeta.raw)) {
        stampedNewByNorm.set(oldMeta.norm, `[${options!.priorRelativeStamp}记] ${oldMeta.raw}`);
      }
      continue;
    }
    let superseded = false;
    const candidateSet = new Set<number>();
    const hasOldActors = oldMeta.actors.size > 0;
    if (debtOldCue.test(oldMeta.raw)) {
      if (hasOldActors) {
        let smallest: number[] | undefined;
        for (const actor of oldMeta.actors) {
          const hits = actorDebtIndex.get(actor);
          if (!hits) { smallest = []; break; }
          if (!smallest || hits.length < smallest.length) smallest = hits;
        }
        for (const idx of smallest ?? []) candidateSet.add(idx);
        for (const idx of manyActorResolutionIndices) candidateSet.add(idx);
      } else {
        for (const idx of allDebtIndices) candidateSet.add(idx);
      }
    }
    const lookupTokens = oldMeta.objectTokens.length ? oldMeta.objectTokens : oldMeta.tokens;
    if (hasOldActors) {
      const actorPool: number[] = [];
      for (const actor of oldMeta.actors) {
        const hits = actorIndex.get(actor);
        if (hits) for (const idx of hits) actorPool.push(idx);
      }
      const boundedActorPool = [...actorPool, ...unnamedResolutionIndices, ...manyActorResolutionIndices];
      if (boundedActorPool.length <= 32) {
        for (const idx of boundedActorPool) candidateSet.add(idx);
      } else {
        const allowed = new Set(boundedActorPool);
        for (const token of lookupTokens) {
          const hits = tokenIndex.get(token);
          if (hits) for (const idx of hits) if (allowed.has(idx)) candidateSet.add(idx);
        }
      }
    } else {
      for (const token of lookupTokens) {
        const hits = tokenIndex.get(token);
        if (hits) for (const idx of hits) candidateSet.add(idx);
      }
    }
    for (const idx of candidateSet) {
      if (itemSupersededBy(oldMeta, newMetas[idx]!)) {
        superseded = true;
        break;
      }
    }
    if (!superseded) {
      // 当新条目也含相对时间时，给保留下来的旧相对时间条目打上原段锚点，避免两套相对日期互相推迟污染（Codex M8-2）。
      if (stampOldRelative && relativeTimeCue.test(oldMeta.raw) && !/^\[第\d+段/u.test(oldMeta.raw)) {
        survivingOld.push(`[${options!.priorRelativeStamp}记] ${oldMeta.raw}`);
      } else {
        survivingOld.push(oldMeta.raw);
      }
    }
  }

  const newItems = newMetas.map(m => stampedNewByNorm.get(m.norm) ?? m.raw);
  if (!survivingOld.length) return fitWholeContinuityItems(newItems, max);
  const combined = [...survivingOld, ...newItems];
  const fullJoined = joinContinuityItems(combined);
  if (fullJoined.length <= max) return fullJoined;

  const keptNew = fitWholeContinuityItems(newItems, max);
  if (keptNew.length >= max) return keptNew;
  const keptOld: string[] = [];
  for (let i = survivingOld.length - 1; i >= 0; i--) {
    const candidateOld = [survivingOld[i]!, ...keptOld];
    const candidateText = `${joinContinuityItems(candidateOld)}\n${keptNew}`;
    if (candidateText.length <= max) {
      keptOld.unshift(survivingOld[i]!);
    } else {
      break;
    }
  }
  return keptOld.length ? `${joinContinuityItems(keptOld)}\n${keptNew}` : keptNew;
}

export function evolve(
  source: Manuscript,
  patch: StoryPatch,
  frames: StoryFrame[],
  action: string,
  sequence: number,
  elapsed?: number,
  options?: { partial?: boolean },
): Manuscript {
  const { head, continuity: c } = source;
  const world = updateWorld(head.world, patch, frames, action, new Set(c.corrections?.map(x => x.subject)));
  const moves = { linger: 1, balanced: 2, brisk: 4 }[head.options.pace];
  const drift = [...(c.drift ?? [])];
  // 区分玩家选择的方向和现场下一步。场景变了，也不能抹掉玩家的长期意愿。
  const aim = patch.direction || patch.focus;
  const quote = patch.intentQuote?.trim();
  if (action && quote && aim && (patch.intent === "interest" || patch.intent === "choose") && statedDirection(action, quote, aim)) {
    drift.push(aim);
    if (patch.intent === "choose" || drift.slice(-5).filter(v => v === aim).length >= 3) {
      world.direction = aim;
      world.focus = patch.focus || aim;
      drift.length = 0;
    }
  }
  if (patch.focus && (patch.intent === "resolved" || (!action && (!patch.intent || patch.intent === "same")))) {
    world.focus = patch.focus;
  }
  const logs = [...(c.updateLog ?? [])];
  for (const entry of world.lore) {
    const previous = head.world.lore.find(x => x.title === entry.title)?.text ?? "";
    if (previous !== entry.text) logs.push({ seq: sequence, label: entry.title, previous, next: entry.text });
  }
  const resetImage = world.facts.length !== head.world.facts.length || patch.visualChange;
  const mergedBackstage = mergeContinuityNotes(c.backstage, patch.backstage, 3000);
  const priorRelativeStamp = c.memoryAt && c.memoryAt.seq !== sequence ? trackStamp(c.memoryAt) : undefined;
  const mergedMemory = mergeContinuityNotes(
    c.memory,
    patch.memory,
    3000,
    priorRelativeStamp ? { priorRelativeStamp } : undefined,
  );
  return {
    head: { ...head, world, validFrom: resetImage ? sequence : head.validFrom,
      ...(resetImage && { visualEpoch: head.revision + 1 }) },
    continuity: {
      ...c,
      ...trackTurn(
        c,
        head.world,
        world,
        mergedMemory,
        retainedInput({ frames, action }) ?? "",
        sequence,
        elapsed,
        {
          ...(patch.memory !== undefined ? { incomingMemory: patch.memory } : {}),
          volume: currentVolume(head).number,
        },
      ),
      unsettled: false, backstage: mergedBackstage, memory: mergedMemory,
      drift: drift.slice(-5),
      // 降级提交（partial=true）无可靠场记时保留原有重大抉择锁定，避免因场记损坏静默解除 awaiting（Codex M11-2）。
      awaiting: options?.partial ? Boolean(c.awaiting) : patch.invite,
      dwell: action ? c.dwell + 1 : 0,
      handback: action ? Number(c.dwell + 1 >= moves) : 0,
      visits: [...new Set([...c.visits, world.place].filter(Boolean))], updateLog: logs.slice(-100),
    },
  };
}
