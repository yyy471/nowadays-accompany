/** 世界书草稿的提交前校验（DL-205）：按书 / 条目 / 字段拆分原因，供 Field 就地提示与首错定位。 */

export type WorldbookVisibility = 'known' | 'author_only';

export type WorldbookEntry = {
  id: string;
  title: string;
  keywords: string[];
  content: string;
  enabled: boolean;
  visibility: WorldbookVisibility;
};

export type WorldbookBook = { id: string; name: string; enabled: boolean; entries: WorldbookEntry[] };

/** 与后端 `worldbook.ts` 的约束保持一致，避免前端放行后再被服务端拒绝。 */
export const WORLDBOOK_KEYWORDS_MAX = 16;
export const WORLDBOOK_KEYWORD_MAX = 64;

export type WorldbookField = 'name' | 'title' | 'keywords' | 'content';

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

/** 列出草稿中所有不满足约束的字段；空草稿视为无问题。 */
export function worldbookIssues(books: readonly WorldbookBook[]): WorldbookIssue[] {
  const issues: WorldbookIssue[] = [];
  for (const book of books) {
    if (!book.name.trim()) {
      issues.push({ bookId: book.id, entryId: null, field: 'name', message: '请填写世界书名称。' });
    }
    for (const entry of book.entries) {
      if (!entry.title.trim()) {
        issues.push({ bookId: book.id, entryId: entry.id, field: 'title', message: '请填写条目标题。' });
      }
      const keywords = entry.keywords.map(key => key.trim()).filter(Boolean);
      if (keywords.length === 0) {
        issues.push({ bookId: book.id, entryId: entry.id, field: 'keywords', message: '请至少填写一个关键词。' });
      } else if (keywords.length > WORLDBOOK_KEYWORDS_MAX) {
        issues.push({ bookId: book.id, entryId: entry.id, field: 'keywords', message: `关键词最多 ${WORLDBOOK_KEYWORDS_MAX} 个，当前 ${keywords.length} 个。` });
      } else if (keywords.some(key => key.length > WORLDBOOK_KEYWORD_MAX)) {
        issues.push({ bookId: book.id, entryId: entry.id, field: 'keywords', message: `每个关键词最多 ${WORLDBOOK_KEYWORD_MAX} 个字符。` });
      }
      if (!entry.content.trim()) {
        issues.push({ bookId: book.id, entryId: entry.id, field: 'content', message: '请填写设定正文。' });
      }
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
