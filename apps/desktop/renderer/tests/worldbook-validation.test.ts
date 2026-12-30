// 世界书草稿校验的纯逻辑测试（DL-205）。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from 'node:test';
import assert from 'node:assert/strict';
import { exportPortableWorldbook, parsePortableWorldbook } from '../../../backend/src/domain/portable-worldbook.ts';
import { parseImportedWorldbook, worldbooksSchema } from '../../../backend/src/domain/worldbook.ts';
import {
  entryKeywordsSummary,
  filterWorldbookEntries,
  previewEntryContent,
  sanitizeWorldbookDraftForSave,
  summarizeWorldbook,
  WORLDBOOK_CONTENT_MAX,
  WORLDBOOK_KEYWORD_MAX,
  WORLDBOOK_KEYWORDS_MAX,
  worldbookEntryFromFields,
  worldbookEntryIssues,
  worldbookFieldError,
  worldbookIssues,
  type WorldbookBook,
  type WorldbookEntry,
} from '../src/components/config/role/worldbook-validation.ts';

const entry = (overrides: Partial<WorldbookEntry> = {}): WorldbookEntry => ({
  id: 'entry-1',
  title: '条目标题',
  keywords: ['关键词'],
  content: '设定正文',
  enabled: true,
  visibility: 'known',
  ...overrides,
});

const book = (overrides: Partial<WorldbookBook> = {}): WorldbookBook => ({
  id: 'book-1',
  name: '世界书',
  enabled: true,
  entries: [entry()],
  ...overrides,
});

test('常驻新字段与触发别名保存后不丢失，地点别名独立', () => {
  const item = entry({ triggerMode: 'constant', keywords: [], authorPriority: 42, aliases: ['风铃铺'],
    semanticPolicy: 'bounded_semantic', place: { aliases: ['西街'] } });
  const draft = [book({ entries: [item] })];
  assert.deepEqual(worldbookIssues(draft), []);
  assert.deepEqual(sanitizeWorldbookDraftForSave(draft), draft);
  assert.deepEqual(filterWorldbookEntries([item], '风铃铺', 'known'), [item]);
  assert.ok(worldbookEntryIssues('book-1', { ...item, triggerMode: 'keyword', constant: true }).length);
});

test('编辑器的优先级、触发别名和联想方式在保存、重开与两种导入中保持一致', () => {
  for (const semanticPolicy of ['off', 'aliases', 'bounded_semantic'] as const) {
    const candidate = worldbookEntryFromFields(entry({
      aliases: [' 夕照 ', '', '夕照', '晚霞'], semanticPolicy, authorPriority: 42,
      ...(semanticPolicy !== 'off' && { place: { aliases: [' 西街 ', '西街'] } }),
    }), '关键词', semanticPolicy === 'off' ? '0' : '-2.5');
    assert.deepEqual(worldbookEntryIssues('book-1', candidate), []);
    const draft = sanitizeWorldbookDraftForSave([book({ entries: [candidate] })]);
    const [reopened] = worldbooksSchema.parse(JSON.parse(JSON.stringify(draft)));
    const raw = JSON.parse(JSON.stringify(exportPortableWorldbook(reopened)));
    const strict = parsePortableWorldbook(raw, 'restored', 'book.json').book;
    const loose = parseImportedWorldbook({ data: raw, fileName: 'book.json' }).book;
    for (const restored of [reopened, strict, loose]) {
      const item = restored?.entries[0];
      assert.equal(item?.authorPriority, semanticPolicy === 'off' ? 0 : -2.5);
      assert.equal(item?.semanticPolicy, semanticPolicy);
      assert.deepEqual(item?.aliases, ['夕照', '晚霞']);
      assert.deepEqual(item?.place?.aliases, semanticPolicy === 'off' ? undefined : ['西街']);
    }
  }
});

test('优先级可清空，拒绝非法数字与未知联想方式，分别定位两种别名错误', () => {
  const reset = worldbookEntryFromFields(entry({ authorPriority: 10 }), '关键词', ' ');
  assert.equal(reset.authorPriority, undefined);
  assert.equal(reset.semanticPolicy ?? 'off', 'off');
  for (const priority of ['-', 'NaN', '1e999']) {
    assert.deepEqual(worldbookEntryIssues('book-1', worldbookEntryFromFields(reset, '关键词', priority))
      .map(issue => issue.field), ['authorPriority']);
  }
  const invalid = entry({ aliases: ['字'.repeat(65)], place: { aliases: Array.from({ length: 17 }, (_, i) => String(i)) },
    semanticPolicy: 'unknown' as WorldbookEntry['semanticPolicy'] });
  assert.deepEqual(worldbookEntryIssues('book-1', invalid).map(issue => issue.field),
    ['aliases', 'placeAliases', 'semanticPolicy']);
});

test('完整草稿没有任何问题', () => {
  assert.deepEqual(worldbookIssues([book()]), []);
  assert.deepEqual(worldbookIssues([]), []);
});

test('书名、标题、正文、关键词缺失时按字段就地报错', () => {
  const issues = worldbookIssues([book({ name: '   ', entries: [entry({ title: ' ', content: '', keywords: [] })] })]);
  assert.deepEqual(issues.map(issue => issue.field), ['name', 'title', 'keywords', 'content']);
  assert.equal(issues[0]?.entryId, null, '书名是书本级字段，entryId 为 null');
  assert.equal(issues[1]?.entryId, 'entry-1');
  assert.deepEqual(issues.map(issue => issue.bookId), ['book-1', 'book-1', 'book-1', 'book-1']);
});

test('关键词只按非空行计数，并在 16 个与 64 字符边界放行', () => {
  const blankLines = entry({ keywords: ['', '  ', '\n'] });
  assert.deepEqual(worldbookIssues([book({ entries: [blankLines] })]).map(issue => issue.field), ['keywords']);

  const maxKeywords = entry({ keywords: Array.from({ length: WORLDBOOK_KEYWORDS_MAX }, (_, index) => `k${index}`) });
  assert.deepEqual(worldbookIssues([book({ entries: [maxKeywords] })]), []);

  const tooManyKeywords = entry({ keywords: Array.from({ length: WORLDBOOK_KEYWORDS_MAX + 1 }, (_, index) => `k${index}`) });
  const tooMany = worldbookIssues([book({ entries: [tooManyKeywords] })]);
  assert.equal(tooMany.length, 1);
  assert.equal(tooMany[0]?.field, 'keywords');
  assert.match(tooMany[0]?.message ?? '', /最多 16 个/);

  const longestKeyword = entry({ keywords: ['长'.repeat(WORLDBOOK_KEYWORD_MAX)] });
  assert.deepEqual(worldbookIssues([book({ entries: [longestKeyword] })]), []);

  const overlongKeyword = entry({ keywords: ['长'.repeat(WORLDBOOK_KEYWORD_MAX + 1)] });
  const overlong = worldbookIssues([book({ entries: [overlongKeyword] })]);
  assert.equal(overlong.length, 1);
  assert.match(overlong[0]?.message ?? '', /最多 64 个字符/);
});

test('问题按书、条目、字段顺序排列，首项即应聚焦的位置', () => {
  const books = [
    book({ id: 'book-1', name: '第一本', entries: [entry({ id: 'entry-1' }), entry({ id: 'entry-2', title: '' })] }),
    book({ id: 'book-2', name: '', entries: [entry({ id: 'entry-3', content: '' })] }),
  ];
  const issues = worldbookIssues(books);
  assert.deepEqual(
    issues.map(issue => `${issue.bookId}:${issue.entryId ?? 'book'}:${issue.field}`),
    ['book-1:entry-2:title', 'book-2:book:name', 'book-2:entry-3:content'],
  );
  assert.equal(issues[0]?.message, '请填写条目标题。');
});

test('worldbookFieldError 只返回匹配书 / 条目 / 字段的原因', () => {
  const issues = worldbookIssues([book({ name: '', entries: [entry({ title: '' })] })]);
  assert.equal(worldbookFieldError(issues, 'book-1', null, 'name'), '请填写世界书名称。');
  assert.equal(worldbookFieldError(issues, 'book-1', 'entry-1', 'title'), '请填写条目标题。');
  assert.equal(worldbookFieldError(issues, 'book-1', 'entry-1', 'name'), undefined);
  assert.equal(worldbookFieldError(issues, 'book-1', null, 'title'), undefined);
  assert.equal(worldbookFieldError([], 'book-1', null, 'name'), undefined);
});

test('DL-227 不设每本条目数上限，支持筛选汇总与单条弹窗校验', () => {
  const manyEntries = Array.from({ length: 75 }, (_, i) => entry({
    id: `entry-${i}`,
    title: `条目-${i}`,
    visibility: i % 3 === 0 ? 'author_only' : 'known',
    enabled: i % 5 !== 0,
  }));
  const largeBook = book({ id: 'large', name: '大百科: / 副本', entries: manyEntries });
  assert.deepEqual(worldbookIssues([largeBook]), []);

  const stats = summarizeWorldbook(largeBook);
  assert.equal(stats.total, 75);
  assert.equal(stats.authorOnly, 25);
  assert.equal(stats.known, 50);
  assert.equal(stats.disabled, 15);
  assert.equal(stats.enabled, 60);

  assert.equal(filterWorldbookEntries(manyEntries, '', 'author_only').length, 25);
  assert.equal(filterWorldbookEntries(manyEntries, '', 'disabled').length, 15);
  assert.equal(filterWorldbookEntries(manyEntries, '条目-74', 'all').length, 1);

  const longContentEntry = entry({ content: '字'.repeat(WORLDBOOK_CONTENT_MAX + 1) });
  assert.match(worldbookEntryIssues('book-1', longContentEntry)[0]?.message ?? '', /最多 1800 个字符/);

  assert.equal(sanitizeWorldbookDraftForSave([largeBook])[0]?.entries.length, 75);
  assert.equal(entryKeywordsSummary(['甲', '乙', '丙', '丁']), '甲、乙、丙 等 4 个');
  assert.equal(previewEntryContent('第一行\n  第二行', 20), '第一行 第二行');
});

test('常驻条目允许无关键词，保存保留两种常驻字段，普通条目仍校验', () => {
  for (const flags of [{ constant: true }, { activation: { constant: true } }]) {
    const books = [book({ entries: [entry({ ...flags, keywords: [' '] })] })];
    assert.deepEqual(worldbookIssues(books), []);
    assert.deepEqual(sanitizeWorldbookDraftForSave(books)[0].entries[0], entry({ ...flags, keywords: [] }));
  }
  assert.equal(worldbookEntryIssues('book', entry({ keywords: [] }))[0].field, 'keywords');
});
