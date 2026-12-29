/** 世界书草稿的提交前校验与纯列表逻辑（DL-182、DL-205、DL-227）。 */

import type { VisualInfo } from '../../../../../../backend/src/domain/visual-library';
export type WorldbookVisibility = 'known' | 'author_only';
export type PlaceCategory = 'indoor' | 'street' | 'outdoor' | 'cafe' | 'neutral';
export type PlaceImage = { mediaType: string; data: string };
export type WorldbookPlace = { aliases?: string[]; category?: PlaceCategory; image?: PlaceImage };

export const PLACE_CATEGORY_LABELS: Record<PlaceCategory, string> = {
  indoor: '室内', street: '街道', outdoor: '户外', cafe: '咖啡馆', neutral: '中性',
};
export const PLACE_IMAGE_TYPES = 'image/png,image/jpeg,image/webp';
export const PLACE_IMAGE_BYTES_MAX = 2 * 1024 * 1024;

export type WorldbookEntry = {
  id: string;
  title: string;
  keywords: string[];
  constant?: boolean;
  activation?: { constant?: boolean };
  content: string;
  enabled: boolean;
  visibility: WorldbookVisibility;
  place?: WorldbookPlace;
  visuals?: (VisualInfo & { image: PlaceImage })[];
};

export type WorldbookBook = { id: string; name: string; enabled: boolean; entries: WorldbookEntry[] };
export type WorldbookEntryFilter = 'all' | 'places' | 'known' | 'author_only' | 'disabled';

/** 与后端 `domain/worldbook.ts` 的边界保持一致（取消每本条目数上限）。 */
export const WORLDBOOK_BOOKS_MAX = 16;
export const WORLDBOOK_TITLE_MAX = 80;
export const WORLDBOOK_KEYWORDS_MAX = 16;
export const WORLDBOOK_KEYWORD_MAX = 64;
export const WORLDBOOK_CONTENT_MAX = 1800;

export type WorldbookField = 'name' | 'title' | 'keywords' | 'content' | 'aliases';

/**
 * 单条字段原因；`entryId` 为 null 表示书名这类书本级字段。
 * 顺序即书、条目、字段的渲染顺序，首项就是应聚焦的位置。
 */
export type WorldbookIssue = {
  bookId: string;
  entryId: string | null;
  field: WorldbookField;
  message: string;
};

export function isConstantEntry(entry: WorldbookEntry) {
  return entry.constant === true || entry.activation?.constant === true;
}

/** 校验单条世界书条目字段，供整书保存与编辑弹窗共用。 */
export function worldbookEntryIssues(bookId: string, entry: WorldbookEntry): WorldbookIssue[] {
  const issues: WorldbookIssue[] = [];
  const title = entry.title.trim();
  if (!title) {
    issues.push({ bookId, entryId: entry.id, field: 'title', message: '请填写条目标题。' });
  } else if (title.length > WORLDBOOK_TITLE_MAX) {
    issues.push({
      bookId,
      entryId: entry.id,
      field: 'title',
      message: `条目标题最多 ${WORLDBOOK_TITLE_MAX} 个字符，当前 ${title.length} 个。`,
    });
  }
  const keywords = entry.keywords.map(key => key.trim()).filter(Boolean);
  if (keywords.length === 0 && !isConstantEntry(entry)) {
    issues.push({ bookId, entryId: entry.id, field: 'keywords', message: '请至少填写一个关键词。' });
  } else if (keywords.length > WORLDBOOK_KEYWORDS_MAX) {
    issues.push({
      bookId,
      entryId: entry.id,
      field: 'keywords',
      message: `关键词最多 ${WORLDBOOK_KEYWORDS_MAX} 个，当前 ${keywords.length} 个。`,
    });
  } else if (keywords.some(key => key.length > WORLDBOOK_KEYWORD_MAX)) {
    issues.push({
      bookId,
      entryId: entry.id,
      field: 'keywords',
      message: `每个关键词最多 ${WORLDBOOK_KEYWORD_MAX} 个字符。`,
    });
  }
  const content = entry.content.trim();
  if (!content) {
    issues.push({ bookId, entryId: entry.id, field: 'content', message: '请填写设定正文。' });
  } else if (content.length > WORLDBOOK_CONTENT_MAX) {
    issues.push({
      bookId,
      entryId: entry.id,
      field: 'content',
      message: `设定正文最多 ${WORLDBOOK_CONTENT_MAX} 个字符，当前 ${content.length} 个。`,
    });
  }
  const aliases = [...new Set(entry.place?.aliases?.map(alias => alias.trim()).filter(Boolean))];
  if (aliases.length > 16 || aliases.some(alias => alias.length > 64)) {
    issues.push({ bookId, entryId: entry.id, field: 'aliases', message: '最多填写 16 个别名，每个不超过 64 字。' });
  }
  return issues;
}

/** 列出草稿中所有不满足约束的字段；空草稿视为无问题。 */
export function worldbookIssues(books: readonly WorldbookBook[]): WorldbookIssue[] {
  const issues: WorldbookIssue[] = [];
  for (const book of books) {
    const name = book.name.trim();
    if (!name) {
      issues.push({ bookId: book.id, entryId: null, field: 'name', message: '请填写世界书名称。' });
    } else if (name.length > WORLDBOOK_TITLE_MAX) {
      issues.push({
        bookId: book.id,
        entryId: null,
        field: 'name',
        message: `世界书名称最多 ${WORLDBOOK_TITLE_MAX} 个字符，当前 ${name.length} 个。`,
      });
    }
    for (const entry of book.entries) {
      issues.push(...worldbookEntryIssues(book.id, entry));
    }
  }
  return issues;
}

/** 取指定书 / 条目 / 字段的原因；未命中时返回 undefined。 */
export function worldbookFieldError(
  issues: readonly WorldbookIssue[],
  bookId: string,
  entryId: string | null,
  field: WorldbookField,
): string | undefined {
  return issues.find(issue => issue.bookId === bookId && issue.entryId === entryId && issue.field === field)?.message;
}

/** 汇总单本世界书的条目规模与知情分布。 */
export function summarizeWorldbook(book: Pick<WorldbookBook, 'entries'>): {
  total: number;
  places: number;
  known: number;
  authorOnly: number;
  enabled: number;
  disabled: number;
} {
  let places = 0;
  let known = 0;
  let enabled = 0;
  for (const entry of book.entries) {
    if (entry.place) places += 1;
    if (entry.visibility === 'known') known += 1;
    if (entry.enabled) enabled += 1;
  }
  const total = book.entries.length;
  return {
    total,
    places,
    known,
    authorOnly: total - known,
    enabled,
    disabled: total - enabled,
  };
}

/** 按筛选维度与标题／关键词／正文关键词过滤条目。 */
export function filterWorldbookEntries(
  entries: readonly WorldbookEntry[],
  query: string,
  filter: WorldbookEntryFilter,
): WorldbookEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter(entry => {
    if (filter === 'places' && !entry.place) return false;
    if (filter === 'known' && entry.visibility !== 'known') return false;
    if (filter === 'author_only' && entry.visibility !== 'author_only') return false;
    if (filter === 'disabled' && entry.enabled) return false;
    if (!needle) return true;
    return (
      entry.title.toLowerCase().includes(needle) ||
      entry.keywords.some(key => key.toLowerCase().includes(needle)) ||
      entry.place?.aliases?.some(alias => alias.toLowerCase().includes(needle)) ||
      entry.content.toLowerCase().includes(needle)
    );
  });
}

/** 规范化单条数据（裁剪首尾空白并去重关键词）。 */
export function sanitizeWorldbookEntry(entry: WorldbookEntry): WorldbookEntry {
  const { place, ...text } = entry;
  const aliases = [...new Set(place?.aliases?.map(alias => alias.trim()).filter(Boolean))];
  return {
    ...text,
    ...(place ? { place: { ...place, aliases: aliases.length ? aliases : undefined } } : {}),
    title: entry.title.trim(),
    content: entry.content.trim(),
    keywords: [...new Set(entry.keywords.map(key => key.trim()).filter(Boolean))],
  };
}

/** 规范化整份草稿以便提交保存。 */
export function sanitizeWorldbookDraftForSave(books: readonly WorldbookBook[]): WorldbookBook[] {
  return books.map(book => ({
    ...book,
    name: book.name.trim(),
    entries: book.entries.map(sanitizeWorldbookEntry),
  }));
}

export function worldbookImageLimitError(books: readonly WorldbookBook[]): string | undefined {
  let roleTotal = 0;
  for (const book of books) {
    const bookTotal = book.entries.reduce((sum, entry) => sum + (entry.place?.image?.data.length ?? 0) +
      (entry.visuals?.reduce((n, v) => n + v.image.data.length, 0) ?? 0), 0);
    if (bookTotal > 8 * 1024 * 1024) return `「${book.name || '未命名世界书'}」的背景图编码总量超过 8 MiB，请移除图片后重试。`;
    roleTotal += bookTotal;
  }
  if (roleTotal > 16 * 1024 * 1024) return '该角色的背景图编码总量超过 16 MiB，请移除图片后重试。';
}

export function entryKeywordsSummary(keywords: readonly string[], limit = 3): string {
  const cleaned = keywords.map(key => key.trim()).filter(Boolean);
  if (cleaned.length === 0) return '暂无关键词';
  if (cleaned.length <= limit) return cleaned.join('、');
  return `${cleaned.slice(0, limit).join('、')} 等 ${cleaned.length} 个`;
}

export function previewEntryContent(text: string, maxLength = 48): string {
  const compacted = text.replace(/\s+/gu, ' ').trim();
  if (!compacted) return '';
  return compacted.length > maxLength ? `${compacted.slice(0, maxLength)}…` : compacted;
}
