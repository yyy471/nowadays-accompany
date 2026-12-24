import { readNumber } from "./novel.js";

// 限于可直接对照的计量单位。避开日期、相对时长、数量词和世界时间推算。
const quantity = /(?<![\d.])(\d{1,12}(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]{1,12})\s*(块钱|[美日欧港澳加新银金]?元|英镑|法郎|千米|公里|厘米|毫米|公斤|千克|毫克|毫升|摄氏度|%)(?!素|旦|年|件|音|气|神)/gu;
const units: Record<string, string> = { 块钱: "元", 千米: "公里", 千克: "公斤" };
function quantities(text: string) {
  const values = new Set<string>();
  for (const [, amount, unit] of text.normalize("NFKC").replace(/(?<=\d),(?=\d{3}\b)/gu, "").matchAll(quantity)) {
    const n = amount!.includes(".") ? Number(amount) : readNumber(amount!);
    if (Number.isFinite(n) && n > 0) values.add(n + (units[unit!] ?? unit!));
  }
  return values;
}

function onlyDenied(source: string, action: string) {
  let denied = false;
  for (let i = source.indexOf(action); i >= 0; i = source.indexOf(action, i + action.length)) {
    const prefix = source.slice(Math.max(0, i - 3), i);
    if (/(?:没人|无人|未曾|没有|没|未)$/u.test(prefix)) denied = true;
    else if (!/(?:别|不要|禁止)$/u.test(prefix)) return false;
  }
  // 单独一句“别做”并不能证明没有发生。
  return denied;
}

/** 只拦明确冲突。缺乏同词证据时无法判断转述真伪，不能以相似度强行否决。 */
export function summarySupported(text: string, source: () => string, unchanged = false): boolean {
  const values = unchanged ? new Set<string>() : quantities(text);
  if (values.size) {
    const original = quantities(source());
    for (const value of values) if (!original.has(value)) return false;
  }
  if (!text.includes("已")) return true;
  for (const sentence of text.split(/[。！；\n]/u)) {
    if (/[?？]|是否|并非|不确定|不能确认|假如|如果|声称|据说|以为|误传|否认/u.test(sentence)) continue;
    for (const match of sentence.matchAll(/已(?:经|(?!经))([\p{Script=Han}]{2})/gu)) {
      if (onlyDenied(source(), match[1]!)) return false;
    }
  }
  return true;
}

/** 只在完整句之间分离冲突。引语、条件和转折中的片段不能独立升级成事实。 */
export function supportedSentences(text: string, allows: (sentence: string, unchanged: boolean) => boolean, previous = "") {
  const split = (s: string) => s.split(/(?<=[。！？\n])/u);
  const old = new Set(split(previous).map(s => s.trim()));
  const parts = split(text);
  if (parts.length > 1 && /[“”「」『』"]|如果|假如|只要|除非/u.test(text)) {
    return allows(text, text === previous) ? text : "";
  }
  return parts.filter(part => !part.trim() || allows(part, old.has(part.trim()))).join("").trim();
}
