import { concernTopics } from "../../domain/concern-signal.js";

export type Clue = { key: string; domain: string; start: number; end: number };
export function formationClues(text: string, offset: number, priority: boolean, original = text) {
  const clues: Clue[] = [];
  if (priority) return [{ key: "verified_output", domain: "operations", start: offset, end: offset + Array.from(text).length }];
  // 先用完整原话排除假设、引述和紧接着的叫停。分段与逗号只负责定位，不能恢复被排除的后半句。
  const active = new Set(concernTopics(original).filter(t => !t.closed).map(t => t.topicKey));
  // SQLite 片段位置以码点计。游标只顺序推进，长文本不重复扫描已读前缀。
  let position = offset, previous = 0;
  for (const match of text.matchAll(/[^。！？!?；;，,\n]+/gu)) {
    const clause = match[0];
    const start = position + Array.from(text.slice(previous, match.index)).length;
    position = start + Array.from(clause).length;
    previous = match.index + clause.length;
    const add = (key: string, domain: string) => clues.push({ key, domain, start, end: position });
    if (/(?:约定|约好|说好|我答应|我保证|承诺|提醒我|取消(?:约|计划|安排|提醒)|不再履行)/u.test(clause)) add("commitment", "characterThreads");
    if (/(?:更正|纠正|改口|说错|我改主意|改成|其实不是)/u.test(clause)) add("correction", "decisions");
    if (/(?:请别|不允许|别再|不要再|明确拒绝|我的底线|过敏|忌口)/u.test(clause)) add("boundary", "learnedPreferences");
    if (/(?:我们|咱们|一起).{0,20}(?:第一次|终于|纪念|毕业|搬家|结婚|完成)|第一次.{0,12}一起/u.test(clause)) add("shared", "operations");
    if (active.size) for (const topic of concernTopics(clause)) {
      if (!topic.closed && active.has(topic.topicKey)) add(topic.topicKey, "characterThreads");
    }
  }
  return clues.length ? clues : [{ key: "ordinary", domain: "operations", start: offset, end: offset + Array.from(text).length }];
}

export function coversClue(key: string, text: string, source: string) {
  if (key === "ordinary" || key === "verified_output") return true;
  const marker: Record<string, RegExp> = {
    commitment: /约定|约好|答应|说好|承诺|提醒|计划|取消|保证/u,
    correction: /更正|纠正|改口|说错|改主意|改成|改为|其实/u,
    boundary: /拒绝|不要|不能|不喜欢|边界|过敏|忌口|别再|避免/u,
    shared: /一起|第一次|纪念|共同|搬家|毕业|结婚/u,
  };
  if (!marker[key]) return text.includes(key) || (key === "头疼" && text.includes("头痛"));
  // 同一原件可以有多个不同承诺或边界，不能只因含有“约定”等分类词就全部划为已覆盖。
  const words = source.replace(/(?:我们|今天|明天|一起|这个|那个|记得|一下|不要|真的|我答应|约好|说好|约定|承诺|提醒我|更正|改成|不要再|别再|我保证)/gu, "");
  if (words.length < 2) return marker[key].test(text);
  for (let i = 0; i + 2 <= words.length; i++) if (text.includes(words.slice(i, i + 2))) return true;
  return false;
}
