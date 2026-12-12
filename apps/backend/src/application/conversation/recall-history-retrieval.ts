import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";

export interface RecallHistoryInput {
  query: string;
  sources?: readonly { messageId?: string; evidenceId?: string; text?: string }[];
  messageIds?: readonly string[];
  terms?: readonly string[];
  windowOnly?: boolean;
  sender?: RecallHistoryRow["sender"];
  registeredUserQuotesOnly?: boolean;
  sourceOnly?: boolean;
}

export interface RecallHistoryRow {
  id: string;
  evidenceId: string | null;
  windowId: string;
  sequence: number;
  sender: "user" | "assistant";
  channel: "scene" | "phone";
  occurredAt: string;
  content: string;
  status: string;
}

export interface RecallMessage extends RecallHistoryRow {
  match: "reference" | "id" | "memory_source" | "query";
  offset: number;
  nextOffset: number | null;
}

export interface RecallCorrection extends RecallMessage {
  anchors: string[];
  relation: "reference" | "same_subject" | "nearby";
  correction: "user_self_correction" | "possible_correction" | "linked_followup";
  /** 能按更正句式直接定位的新说法。只用于按实体匹配世界书。 */
  worldbookClue?: string;
  /** 明确被否定的旧名。保留原话，避免仍以旧名查阅世界书。 */
  replacedText?: string;
  /** 句式明确改名、改地点或改交付对象。 */
  entityReplacement?: true;
  /** 同一窗口、同一原话中可明确比较的主体和被更正字段。 */
  replacementField?: { subject: string; field: string };
}

export interface RecallHistoryResult {
  available: boolean;
  messages: RecallMessage[];
  corrections: RecallCorrection[];
  worldbookClues: string[];
}

interface HistoryReader {
  byIds(messageIds: readonly string[], evidenceIds: readonly string[]): RecallHistoryRow[];
  byTerms(terms: readonly string[]): Iterable<RecallHistoryRow>;
  linked(anchorIds: readonly string[]): Array<{ sourceId: string; targetId: string }>;
  later(anchor: RecallHistoryRow, terms: readonly string[]): Iterable<RecallHistoryRow>;
  nextUser(anchor: RecallHistoryRow): RecallHistoryRow | undefined;
}

interface Term { text: string; weight: number }
interface Hit extends Term { index: number }
interface Candidate { row: RecallHistoryRow; match: RecallMessage["match"]; score: number; index: number }

const MAX_MESSAGES = 4;
const MAX_CORRECTIONS = 4;
const COMMON_FRAGMENTS = new Set(
  "你好 谢谢 我想 想要 想问 核对 确认 记得 记不 不记 还记 得吗 你还 我还 我说 你说 说过 说的 讲过 你提 提过 我们 我是 你的 我的 是我 是谁 谁的 谁了 的那 那个 这个 那家 这家 那次 那天 后来 之前 特意 那里 这里 当时 上次 一下 其实 可以 请问 对方 不是 不对 有没有 叫做 本来 原来".split(" "),
);

/** 只将明确的第一人称自纠当作可确认的来源提示。 */
export function isUserSelfCorrection(content: string): boolean {
  const opening = content.trim().split(/[。！!；;\n]/u, 1)[0] ?? "";
  return !/[？?]|吗|么[，,]?$|的话|才怪/u.test(opening) &&
    /^(?:(?:啊|对了|不好意思|抱歉|等等)[，,\s]+)?(?:我(?:刚才|刚刚|之前|上次|前面)?(?:说|讲|写|记|打)错(?:了|啦|[，,])|我(?:来)?更正一下|I (?:misspoke|meant to say)\b)/iu.test(opening);
}

export function correctionSignal(content: string): RecallCorrection["correction"] | undefined {
  if (isUserSelfCorrection(content)) return "user_self_correction";
  const opening = content.trim().split(/[。！!；;\n]/u, 1)[0] ?? "";
  if (/[？?]/u.test(opening) || /^[“「『"']/u.test(opening) || /(?:说|写|问|转述)[：:]\s*[“「『"']/u.test(opening)) return undefined;
  if (/^(?:更正|纠正|修正|改口)(?:一下)?[：:,，]/u.test(opening) ||
    /不是[^，,]{1,40}[，,]\s*(?:而?是|应该是)|^(?:(?:那句|名字|说法|刚才那句)(?:弄错了|说反了|不对)|(?:更名为|改叫|改为|换成))/u.test(opening)) return "possible_correction";
  return undefined;
}

type EntityReplacement = Pick<RecallCorrection, "worldbookClue" | "replacedText" | "entityReplacement" | "replacementField">;

/** 只把明确改名、改地点或改交付对象的后半句用作世界书线索。 */
function entityReplacement(content: string): EntityReplacement {
  let result: EntityReplacement = {};
  for (const sentence of content.split(/[。！!；;\n]/u)) {
    if (/[？?]/u.test(sentence)) continue;
    const pair = /不是(?:叫|名为)?\s*[“「『"]([^“”「」『』"]{2,100})[”」』"]\s*[，,]\s*(?:而是|是|应该是)\s*([^，,]{2,100})/u.exec(sentence) ??
      /(?:不是叫|不叫|并非叫|(?:名字|店名|名称)不是)\s*([^，,]{2,100})[，,]\s*(?:而是|而叫|是|应该叫)\s*([^，,]{2,100})/u.exec(sentence);
    if (pair?.[1] && pair[2]) {
      result = { worldbookClue: pair[2].trim(), replacedText: pair[1].trim(), entityReplacement: true };
      continue;
    }
    const naming = /(?:(?<name>(?:其实|实际上?|正确的?|正式|现在)(?:叫(?:做)?|名为|称作)|改叫|改名(?:为|叫)|更名(?:为|叫))|(?<field>目的地|地点|地址|交付点|收件人|会面地|店名|名称|名字|场地)(?:其实|现在)?(?:改为|改成|更正为|应为|是)|(?:最后|最终|现在)(?:定下来的?|定下的|选定的|决定的)(?:是|为)|(?:应当|应该|需要|改成|改为)(?:送交|送到|寄到|交给|提交到|交至))\s*(?<value>[^，,]{2,100})/u.exec(sentence);
    const value = naming?.groups?.value?.trim();
    if (!naming || !value) continue;
    const field = naming.groups?.name || /^(?:店名|名称|名字)$/u.test(naming.groups?.field ?? "")
      ? "名称" : naming.groups?.field;
    const subject = (sentence.slice(0, naming.index).split(/[，,:：]/u).at(-1) ?? "")
      .normalize("NFKC").trim().toLowerCase().replace(/(?:的|\s)+$/u, "");
    const explicitSubject = subject.length >= 3 &&
      !/^(?:[这那该](?:个|家|间|位|处|里)?|本)(?:店|铺|馆|店铺|铺子|小店|实体|地方|场地|人)?$/u.test(subject);
    result = { worldbookClue: value, entityReplacement: true,
      ...(field && explicitSubject ? { replacementField: { subject, field } } : {}) };
  }
  return result;
}

/** “我刚才说错了，是 X”只有紧接唯一明确称呼时才给出新名线索。 */
function adjacentReplacement(content: string, earlier: string): Pick<RecallCorrection, "worldbookClue" | "replacedText" | "entityReplacement"> {
  const oldNames = [...earlier.matchAll(/(?:那家|这家|店名|名称|名字|铺子|小店)[^，,。；;]{0,16}(?:叫(?:做)?|名为)\s*([^，,。；;？?\n]{1,40})/gu)];
  const next = /^(?:我(?:刚才|刚刚|前面)(?:说|讲|写|记|打)错(?:了|啦))[，,]\s*(?:应该是|应当是|其实是|是)\s*([^，,。；;？?\n]{1,40})[。！!]?\s*$/u
    .exec(content.trim())?.[1]?.trim();
  const old = oldNames.length === 1 ? oldNames[0]?.[1]?.trim() : undefined;
  if (!old || !next || /^(?:没有|不是|由[你我他她]|[你我他她](?:们|来|去|负责))|(?:的话|吗)$/u.test(next)) return {};
  return { worldbookClue: next, replacedText: old.replace(/^[“「『"]|[”」』"]$/gu, ""), entityReplacement: true };
}

function termsOf(parts: readonly string[], weight = 1): Term[] {
  const terms = new Map<string, Term>();
  for (const part of parts) {
    const value = part.toLowerCase().slice(0, 600);
    const lexical = new Set(memoryQueryTokens(value, "auto"));
    const add = (text: string, scale: number) => {
      if (text.length < 2 || COMMON_FRAGMENTS.has(text)) return;
      const term = { text, weight: weight * scale * Math.min(text.length, 10) ** 2 };
      if (term.weight > (terms.get(text)?.weight ?? 0)) terms.set(text, term);
    };
    for (const text of lexical) add(text, 1.3);
    // 词切分会拆开生僻人名和店名。连续短片段补足这种精确匹配。
    for (const phrase of value.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
      for (let index = 0; index < phrase.length - 1; index++) {
        for (let width = 2; width <= 6 && index + width <= phrase.length; width++) {
          add(phrase.slice(index, index + width), width === 2 ? 0.55 : 1);
        }
      }
    }
  }
  return [...terms.values()];
}

function independentHits(terms: readonly Term[], content: string): Hit[] {
  const lower = content.toLowerCase();
  const hits = terms.flatMap((term) => {
    const index = lower.indexOf(term.text);
    return index < 0 ? [] : [{ ...term, index }];
  }).sort((left, right) => right.weight - left.weight);
  const independent: Hit[] = [];
  for (const hit of hits) {
    if (independent.every((other) => hit.index + hit.text.length <= other.index ||
      other.index + other.text.length <= hit.index)) independent.push(hit);
    if (independent.length === 4) break;
  }
  return independent;
}

/** SQL 候选预筛用较短词及三字片段，旧消息可按编号或实际引用绕过词检索。 */
function probes(primary: readonly Term[], secondary: readonly Term[]): string[] {
  const take = (terms: readonly Term[], limit: number) => terms.length <= limit
    ? terms.map(({ text }) => text)
    : Array.from({ length: limit }, (_, index) => terms[Math.round(index * (terms.length - 1) / (limit - 1))]!.text);
  return [...new Set([
    ...take(primary.filter(({ text }) => text.length === 3), 44),
    ...take(primary.filter(({ text }) => text.length >= 4 && text.length <= 12), 24),
    ...take(secondary.filter(({ text }) => text.length >= 3 && text.length <= 12), 24),
    ...take(primary.filter(({ text, weight }) => text.length === 2 && weight > 4), 12),
    ...take(primary.filter(({ text }) => text.length === 2), 8),
  ])];
}

function compareCandidate(left: Candidate, right: Candidate): number {
  return right.score - left.score || right.row.occurredAt.localeCompare(left.row.occurredAt) ||
    right.row.sequence - left.row.sequence;
}

function excerpt({ row, index, match }: Candidate): RecallMessage {
  const { content, ...source } = row;
  let offset = Math.max(0, index - 160);
  if (offset > 0 && /[\uDC00-\uDFFF]/u.test(content[offset] ?? "")) offset--;
  let end = Math.min(content.length, offset + 620);
  if (end < content.length && /[\uDC00-\uDFFF]/u.test(content[end] ?? "")) end--;
  return { ...source, content: content.slice(offset, end), match, offset, nextOffset: end < content.length ? end : null };
}

export function rankRecallHistory({ input, currentTexts, currentReferences, reader }: {
  input: RecallHistoryInput;
  currentTexts: readonly string[];
  currentReferences: readonly string[];
  reader: HistoryReader;
}): RecallHistoryResult {
  const query = input.query.trim();
  const primary = termsOf([query]);
  const current = termsOf(currentTexts, 0.65);
  const hints = termsOf(input.terms?.slice(0, 8) ?? [], 0.5);
  const contextualTerms = [...current, ...hints];
  const references = new Set(input.sourceOnly ? [] : currentReferences);
  const explicitIds = new Set([...(input.messageIds?.slice(0, 30) ?? []),
    ...(input.sourceOnly ? [] : (query.match(/[a-z0-9][a-z0-9:_-]{7,511}/gi) ?? []).slice(0, 12))]);
  const sources = input.sources?.slice(0, 30) ?? [];
  const direct = reader.byIds(
    [...references, ...explicitIds, ...sources.flatMap(({ messageId }) => messageId ? [messageId] : [])],
    [...explicitIds, ...sources.flatMap(({ evidenceId }) => evidenceId ? [evidenceId] : [])],
  );
  const selected = new Map<string, Candidate>();
  const foundCorrections: Candidate[] = [];
  function consider(row: RecallHistoryRow, match: RecallMessage["match"], boost: number, sourceText = "") {
    const hits = independentHits(primary, row.content);
    const hint = independentHits(contextualTerms, row.content);
    const relevance = hits.reduce((sum, hit) => sum + hit.weight, 0) + (hint[0]?.weight ?? 0);
    const exact = query.length > 1 && row.content.toLowerCase().includes(query.toLowerCase());
    if (!boost && !exact && relevance < 8.5) return;
    const index = Math.max(0, sourceText && row.content.includes(sourceText) ? row.content.indexOf(sourceText) :
      hits[0]?.index ?? hint[0]?.index ?? 0);
    const candidate = { row, match, score: boost + relevance + (exact ? 12 : 0), index };
    if (!boost && row.sender === "user" && correctionSignal(row.content)) {
      foundCorrections.push(candidate);
      foundCorrections.sort(compareCandidate);
      if (foundCorrections.length > MAX_MESSAGES) foundCorrections.pop();
    } else if ((selected.get(row.id)?.score ?? -1) < candidate.score) {
      selected.set(row.id, candidate);
    }
  }
  for (const row of direct) {
    if (input.sender && row.sender !== input.sender) continue;
    const referenced = references.has(row.id);
    const byId = explicitIds.has(row.id) || row.evidenceId !== null && explicitIds.has(row.evidenceId);
    const source = sources.find(({ messageId, evidenceId }) => row.id === messageId || row.evidenceId === evidenceId);
    consider(row, referenced ? "reference" : byId ? "id" : "memory_source", referenced ? 3000 : byId ? 2500 : 1000, source?.text);
  }
  if (!input.sourceOnly) {
    for (const row of reader.byTerms(probes(primary, contextualTerms))) {
      if (!selected.has(row.id)) consider(row, "query", 0);
    }
  }
  const ranked = [...selected.values()].sort(compareCandidate);
  const linked = reader.linked([...ranked.slice(0, MAX_MESSAGES * 2), ...foundCorrections].map(({ row }) => row.id));
  const chains = reader.linked(linked.flatMap(({ sourceId, targetId }) => [sourceId, targetId]));
  const linkedRows = new Map(reader.byIds([...new Set([...linked, ...chains].flatMap(({ sourceId, targetId }) => [sourceId, targetId]))], [])
    .map((row) => [row.id, row]));
  const links = [...linked, ...chains];
  for (const correction of foundCorrections) {
    for (const link of linked) {
      if (link.sourceId !== correction.row.id) continue;
      const target = linkedRows.get(link.targetId);
      if (target && (!input.sender || target.sender === input.sender) && target.windowId === correction.row.windowId && target.sequence < correction.row.sequence) {
        if (!ranked.some(({ row }) => row.id === target.id)) {
          ranked.push({ row: target, match: "reference", score: correction.score, index: 0 });
        }
        if (correctionSignal(target.content)) {
          for (const previousLink of chains) {
            if (previousLink.sourceId !== target.id || ranked.some(({ row }) => row.id === previousLink.targetId)) continue;
            const previous = linkedRows.get(previousLink.targetId);
            if (previous && (!input.sender || previous.sender === input.sender) && previous.windowId === target.windowId && previous.sequence < target.sequence) {
              ranked.push({ row: previous, match: "reference", score: correction.score, index: 0 });
            }
          }
        }
      }
    }
  }
  const anchors = ranked.sort(compareCandidate).slice(0, MAX_MESSAGES);
  const corrections = new Map<string, RecallCorrection>();
  function addCorrection(row: RecallHistoryRow, anchor: RecallHistoryRow, relation: RecallCorrection["relation"], kind: RecallCorrection["correction"], via?: string) {
    const existing = corrections.get(row.id);
    const ids = via ? [anchor.id, via] : [anchor.id];
    if (existing) {
      for (const id of ids) if (!existing.anchors.includes(id)) existing.anchors.push(id);
      return;
    }
    const named = kind === "linked_followup" ? {} : relation === "nearby"
      ? adjacentReplacement(row.content, anchor.content) : entityReplacement(row.content);
    const clueOffset = named.worldbookClue === undefined ? 0 : row.content.lastIndexOf(named.worldbookClue);
    corrections.set(row.id, {
      ...excerpt({ row, index: clueOffset < 480 ? 0 : clueOffset, match: relation === "reference" ? "reference" : "query", score: 0 }),
      anchors: ids, relation, correction: kind, ...named,
    });
  }
  for (const { row: anchor } of anchors) {
    for (const { sourceId, targetId } of links) {
      const row = linkedRows.get(sourceId);
      if (targetId === anchor.id && row?.sender === "user" && row.windowId === anchor.windowId && row.sequence > anchor.sequence) {
        const marker = correctionSignal(row.content);
        if (marker) {
          for (const chain of chains) {
            if (chain.targetId !== row.id) continue;
            const later = linkedRows.get(chain.sourceId);
            const laterMarker = later && correctionSignal(later.content);
            if (later && laterMarker && later.windowId === row.windowId && later.sequence > row.sequence) {
              addCorrection(later, anchor, "reference", laterMarker, row.id);
            }
          }
        }
        addCorrection(row, anchor, "reference", marker ?? "linked_followup");
      }
    }
  }
  for (const { row: anchor } of anchors) {
    const oldTerms = termsOf([anchor.content]);
    let subject = independentHits(primary, anchor.content).filter(({ text }) => text.length >= 4);
    if (!subject.length) subject = independentHits(current, anchor.content).filter(({ text }) => text.length >= 4);
    const strongest = subject[0]?.weight ?? 0;
    const subjectKeys = subject.filter(({ weight }) => weight >= strongest * 0.8);
    const keys = subjectKeys.length ? subjectKeys.map(({ text }) => text) : probes(oldTerms, []).slice(0, 32);
    for (const row of reader.later(anchor, keys)) {
      if (corrections.size >= MAX_CORRECTIONS) break;
      const marker = correctionSignal(row.content);
      if (!marker) continue;
      const lower = row.content.toLowerCase();
      // 问题与旧原话有明确的共同主体时，类别词或同一个人名不足以替换该主体。
      const sameSubject = subjectKeys.length ? subjectKeys.some(({ text }) => lower.includes(text)) :
        independentHits(oldTerms, row.content).filter(({ text }) => text.length >= 3).length >= 2;
      if (sameSubject) addCorrection(row, anchor, "same_subject", marker);
    }
    const next = anchor.sender === "user" ? reader.nextUser(anchor) : undefined;
    if (next && /^我(?:刚才|刚刚|前面)(?:说|讲|写|记|打)错/u.test(next.content.trim()) && isUserSelfCorrection(next.content)) {
      addCorrection(next, anchor, "nearby", "possible_correction");
    }
  }
  const includedCorrections = [...corrections.values()].sort((left, right) =>
    Number(right.correction !== "linked_followup") - Number(left.correction !== "linked_followup") ||
    Number(right.relation === "reference") - Number(left.relation === "reference") ||
    Number(right.relation === "same_subject") - Number(left.relation === "same_subject") ||
    right.occurredAt.localeCompare(left.occurredAt) || right.sequence - left.sequence).slice(0, MAX_CORRECTIONS);
  const messages = anchors.filter(({ row }) => !corrections.has(row.id)).map(excerpt);
  if (!messages.length && !includedCorrections.length && foundCorrections[0]) {
    // 独立的最新说法仍可回读。无法关联到旧消息时不判断它更正了谁。
    messages.push(excerpt(foundCorrections[0]));
  }
  return {
    available: true,
    messages,
    corrections: includedCorrections,
    worldbookClues: includedCorrections.flatMap(({ worldbookClue }) => worldbookClue ? [worldbookClue] : []),
  };
}
