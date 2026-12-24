import { AppError } from "./errors.js";

export interface Chapter { number: number; text: string; missing: boolean }
export interface Novel { title: string; encoding: string; chapters: Chapter[]; extra: number; numbered: boolean }
export interface NovelSummary {
  title: string; encoding: string; count: number; characters: number; missing: number[]; extra: number; numbered: boolean;
}

const numeral = "零一二三四五六七八九";
export function readNumber(value: string): number {
  const raw = value.normalize("NFKC").replaceAll("〇", "零").replaceAll("两", "二");
  if (/^\d+$/u.test(raw)) return Number(raw);
  if (/^[零一二三四五六七八九]+$/u.test(raw)) return Number([...raw].map(c => numeral.indexOf(c)).join(""));
  let base = 0, group = 0, digit = 0;
  for (const c of raw) {
    if (numeral.includes(c)) { digit = numeral.indexOf(c); continue; }
    if (c === "万") { base += (group + digit || 1) * 10000; group = digit = 0; continue; }
    const place = c === "十" ? 10 : c === "百" ? 100 : c === "千" ? 1000 : 0;
    if (!place) return NaN;
    group += (digit || 1) * place;
    digit = 0;
  }
  return base + group + digit;
}

// 原书章号仅供定位，缺章、卷内重新编号和番外不会悄悄改写后文的地址。
const heading = /^(?:#{1,6}[ \t]*)?(?:第[ \t]*([0-9０-９零〇一二两三四五六七八九十百千万]{1,10})[ \t]*[章节回]|chapter\s+(\d{1,6})\b)/iu;
const extra = /^(?:#{1,6}\s*)?(?:番外(?:篇|[-—　：: \d一二三四五六七八九十]|$)|完本感言|完结感言|推书(?:章|[：:])|新书(?:发布|已发))/u;
const stub = /编辑正在处理中|内容更新后.{0,12}刷新|本章(?:正在|还在)更新|本章内容(?:缺失|未完)|暂无章节内容/u;

export function splitNovel(input: { title: string; text: string; encoding: string }): Novel {
  const raw = input.text.replace(/\r\n?/g, "\n").replace(/^[\t 　]+|[ \t　]+$/gmu, "").replace(/\n{3,}/gu, "\n\n").trim();
  const chapters: Chapter[] = [];
  let parts = 0, from = 0, next = 0, skipping = false, advertising = false;
  function end(to: number) {
    if (skipping || !next) return;
    const text = raw.slice(from, to).replace(/(?:\n|^)[（(](?:ps\d?|作者的话)[：:][^\n]*$/gimu, "").trim();
    chapters.push({ number: next, text, missing: !text || (text.length < 500 && stub.test(text)) });
  }
  for (const match of raw.matchAll(/^[^\n]{1,112}$/gmu)) {
    const line = match[0];
    const hit = heading.exec(line);
    const ad = /^(?:注册本站会员|推荐大神作者[：:]|.{0,10}先注册个会员|新书试读)/u.test(line);
    if (!hit && !extra.test(line) && !ad) continue;
    if (advertising && hit && readNumber(hit[1] || hit[2] || "") === 1 && chapters.length > 1) continue;
    end(match.index);
    advertising = ad;
    skipping = !hit;
    if (!hit) { parts++; next = 0; }
    else next = readNumber(hit[1] || hit[2] || "") || chapters.length + 1;
    from = match.index + line.length;
    if (chapters.length > 30000) throw new AppError(400, "NOVEL_CHAPTER_LIMIT", "章节过多，请分卷导入。");
  }
  end(raw.length);
  const numbered = !!chapters.length;
  if (!numbered) {
    for (const text of sceneChunks(raw, 7500)) chapters.push({ number: chapters.length + 1, text, missing: false });
  }
  if (!chapters.some(c => !c.missing)) throw new AppError(400, "NOVEL_NO_TEXT", "未找到有效的章节正文。");
  return { title: input.title, encoding: input.encoding, chapters, extra: parts, numbered };
}
export function summarizeNovel({ title, encoding, chapters, extra, numbered }: Novel): NovelSummary {
  return { title, encoding, count: chapters.length, numbered, extra,
    characters: chapters.reduce((n, ch) => n + ch.text.length, 0),
    missing: chapters.flatMap((ch, i) => ch.missing ? [i + 1] : []) };
}

/** 优先保留整段、对白轮次和场景分隔，超长单段在句末截取。 */
export function sceneChunks(text: string, max = 4400): string[] {
  const chunks: string[] = [];
  for (let pos = 0; pos < text.length;) {
    let end = Math.min(text.length, pos + max);
    if (end < text.length) {
      const start = pos + Math.floor(max * 0.58);
      const tail = text.slice(start, end);
      const cut = Math.max(tail.lastIndexOf("\n\n"), tail.lastIndexOf("\n***"));
      const boundary = cut >= 0 ? cut : tail.lastIndexOf("\n");
      const stop = boundary >= 0 ? boundary : Math.max(tail.lastIndexOf("。"), tail.lastIndexOf("！"), tail.lastIndexOf("？"));
      if (stop >= 0) end = start + stop + 1;
      if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
    }
    const part = text.slice(pos, end).trim();
    if (part) chunks.push(part);
    pos = end;
  }
  return chunks;
}

export type Focus = "all" | "dialogue" | "narrative" | "action";
export function styleScenes(novel: Novel, focus: Focus, budget = 32000): string[] {
  // 单章很长时也从多个位置取样，避免一整本只有一个长章节时只留下几千字。
  const sections = novel.chapters.flatMap(c => c.missing ? [] :
    c.text.length > 9000 ? sceneChunks(c.text, 5200) : [c.text]);
  if (!sections.length || budget < 2) return [];
  const count = Math.min(sections.length, Math.max(1, Math.floor(budget / 3000)));
  const result: string[] = [];
  const size = Math.min(Math.floor(budget / count), 5200);
  const cue = focus === "dialogue" ? /[“「？！”]|说道|问道|答道|低声/gu :
    focus === "action" ? /(?:冲|击|跳|抓|按|追|撞|抽出|拔出|爆|掠|劈|跑)/gu :
    focus === "narrative" ? /[。]|天空|空气|街道|脚步|沉默|想到/gu : /[。！？“”]/gu;
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * sections.length / count), end = Math.floor((i + 1) * sections.length / count);
    const center = Math.floor((from + end) / 2);
    let best = "", rank = -1;
    for (const section of sections.slice(Math.max(from, center - 4), Math.min(end, center + 5))) {
      for (const piece of sceneChunks(section, size)) {
        const score = (piece.match(cue)?.length ?? 0) + piece.length / 100;
        if (score > rank) { best = piece; rank = score; }
      }
    }
    if (best) result.push(best);
  }
  return result;
}
