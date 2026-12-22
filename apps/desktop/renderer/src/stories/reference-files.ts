import type { SourceDocument } from './story-api';

const object = (item: unknown): Record<string, unknown> =>
  item && typeof item === 'object' ? item as Record<string, unknown> : {};

// 导入世界书时只接受可读标题和正文。剔除开关、脚本、触发器与潜在的内嵌图片。
export function worldbookText(json: string) {
  const source: unknown = JSON.parse(json);
  const root = object(source);
  const books = Array.isArray(root.books) ? root.books : [root.character_book ?? source];
  const lines: string[] = [];
  for (const book of books) {
    const { entries, lore, enabled } = object(book);
    if (enabled === false) continue;
    for (const raw of Object.values(object(entries ?? lore ?? (Array.isArray(book) ? book : null)))) {
      const row = object(raw);
      if (row.enabled === false || row.disable === true || row.disabled === true) continue;
      const title = [row.title, row.name, row.comment].find(v => typeof v === 'string' && v.trim());
      const text = row.content ?? row.text;
      if (typeof text === 'string' && text.trim()) lines.push([title, text.trim()].filter(Boolean).join('\n'));
    }
  }
  return lines.join('\n\n');
}

export async function textDocuments(file: File, work: string): Promise<SourceDocument[]> {
  if (!/\.(?:txt|md|json)$/iu.test(file.name) || file.size > 6 * 1024 * 1024) {
    throw new Error('请选择不超过 6 MB 的文本文档或 JSON 世界书。');
  }
  const data = await file.text();
  let content = data.trim();
  if (/\.json$/iu.test(file.name)) {
    try { content = worldbookText(data); }
    catch { throw new Error('无法识别这份 JSON 世界书。'); }
  }
  if (!content || content.includes('\0')) throw new Error('没有找到可用的设定正文。');
  const parts = content.match(/[\s\S]{1,32000}/gu) ?? [];
  return parts.map((text, i) => ({
    id: crypto.randomUUID(), title: file.name.slice(0, 132) + (parts.length > 1 ? ' · ' + (i + 1) : ''),
    work, content: text, images: [], retrieved: new Date().toISOString(),
  }));
}
