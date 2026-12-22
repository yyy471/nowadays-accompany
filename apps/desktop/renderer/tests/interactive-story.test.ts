import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { advance, nextTurn, pageEnd, slots, startBook, takeOver, visit, type Plan } from '../src/stories/story';

const plan: Plan = {
  title: '山路', motif: 'sky', genre: '旅途', volume: '第一卷', scene: '启程',
  person: '向导', bond: '初识', place: '驿站', premise: '去看雪', goal: '穿过垭口',
  opening: '天刚亮。', fact: '今天没有班车。',
};

test('选书按部计数，双部保持顺序，三部以上首尾切换不出现重复作品', () => {
  assert.deepEqual(slots(0, 0), []);
  assert.deepEqual(slots(1, 0), [0]);
  assert.deepEqual(slots(2, 0), [0, 1]);
  assert.deepEqual(slots(2, 1), [0, 1]);
  assert.deepEqual(slots(3, 0), [2, 0, 1]);
  assert.deepEqual(slots(8, 7), [6, 7, 0]);
  const a = startBook(plan, 'a');
  const b = { ...startBook(plan, 'b'), draft: '带上信', offset: 2 };
  const books = [a, b];
  assert.deepEqual(visit(books, b), [b, a]);
  assert.deepEqual(books, [a, b]);
});

test('自动播放只消费本轮已有的分页和分镜，显式继续才打开下一轮', () => {
  const first = { ...startBook(plan, 'test', [{ text: '天亮。下雪。' }, { text: '上车吧。' }, { text: '抵达。' }]), end: 1 };
  const page = advance(first, 3);
  assert.equal(page.index, 0);
  assert.equal(page.offset, 3);
  assert.equal(nextTurn(page), page);
  const last = advance(page, 6);
  assert.equal(last.index, 1);
  assert.equal(last.offset, 0);
  assert.equal(advance(last, 4), last);
  const next = nextTurn(last);
  assert.equal(next.index, 2);
  assert.equal(next.end, 2);
  assert.equal(nextTurn(next), next);
  assert.equal(advance(next, 3), next);
});

test('接管保留换行、标记和空格，长文中途插入仍可读完未显示的内容', () => {
  const source = startBook(plan, 'test', [{ text: '风停了。云散了。' }, { text: '下一轮。' }]);
  const draft = ' 「我想留下。」\n（把信递给向导。） ';
  const book = { ...source, end: 0, draft };
  const result = takeOver(book, 4);
  assert.equal(result.draft, '');
  assert.equal(result.index, 1);
  assert.equal(result.end, 2);
  assert.deepEqual(result.frames.map(f => f.text), ['风停了。', draft, '云散了。', '下一轮。']);
  assert.equal(result.frames[1].speaker, '我');
  assert.equal(book.draft, draft);
  assert.equal(source.frames.length, 2);
  assert.equal(takeOver(source), source);
});

test('分页优先段落和完整句，动态缩窄仍能拼回原文，不切断组合字符', () => {
  const fit = (limit: number) => (value: string) => value.length <= limit;
  assert.equal(pageEnd('云。\n风。雨雪。', 0, fit(6)), 3);
  assert.equal(pageEnd('“停下！”雪越下越大。', 0, fit(7)), 5);
  const icon = '👩🏽‍🚀';
  const text = '开头。' + icon + '见'.repeat(300) + '\n天亮。  ';
  let offset = 0;
  const pages: string[] = [];
  while (offset < text.length) {
    const to = pageEnd(text, offset, fit(pages.length % 2 ? 5 : 43));
    assert.ok(to > offset);
    pages.push(text.slice(offset, to));
    offset = to;
  }
  assert.equal(pages[1], icon);
  assert.equal(pages.join(''), text);
  assert.equal(pageEnd(text, text.length, fit(10)), text.length);
});
