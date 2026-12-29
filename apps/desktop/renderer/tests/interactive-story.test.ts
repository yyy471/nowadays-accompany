import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { advance, nextTurn, pageEnd, slots, startBook, takeOver, visit, type Plan } from '../src/stories/story';
import { afterChange, anchor, currentVisual, durableMark, followReply, mark, playback, readingCopy, visibleArt, volumeCaption, type Pending } from '../src/stories/playback';
import { newProject, validOptions } from '../src/stories/preferences';
import type { Artwork, StoryDetail, StoryTurn } from '../src/stories/story-api';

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
  assert.deepEqual(slots(7, 4), [3, 4, 5]);
  for (let count = 3; count <= 32; count++) {
    for (let i = 0; i < count; i++) {
      const row = slots(count, i);
      assert.equal(new Set(row).size, 3);
      assert.equal(row[1], i);
      assert.equal(slots(count, row[2])[0], i);
    }
  }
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

function novel(): StoryDetail {
  function turn(sequence: number, lines: string[]): StoryTurn {
    return { id: String(sequence), sequence, volume: 1, imageFrom: sequence, action: '', people: [],
      clock: '', place: '', summary: '', focus: '', created: '', frames: lines.map(text => ({ text, speaker: '' })) };
  }
  return {
    id: 'book', revision: 3, nextBefore: null, nextAfter: null, validFrom: 2, artwork: [], painting: 0, interrupted: false, imageError: null,
    finished: false, changes: [], world: { clock: '', place: '', visual: '', focus: '', party: '',
      background: '', summary: '', people: [], lore: [], facts: [] }, options: newProject([]).options,
    page: { title: '一本书', protagonist: '我', premise: '', genre: '随笔', motif: 'tide' },
    costs: { requests: 0, images: 0, automatic: 0, input: 0, output: 0, actualUsd: null, estimatedUsd: null, unknown: 0 },
    volumes: [{ number: 1, title: '归途', outline: '', chronicle: '', cover: 'cover' }],
    progress: { turnId: '2', frame: 0, offset: 1, draft: '  想说\n  的话', speed: 1, novel: false, reveal: true },
    turns: [turn(1, ['走吧！']), turn(2, ['门开了。', '风吹进来。'])],
  };
}

test('档案展示仅本地的当前参考，过滤过去和未读的形象与其他对象', () => {
  const story = novel();
  const data = {
    id: 'pic', objectId: 'p', kind: 'place', current: true, target: 'lore', subject: '车站',
    version: '初版', origin: '本人上传', permission: 'display', epoch: 0, volume: 1, since: 2,
  } as const;
  story.visuals = [data];
  assert.equal(currentVisual(story, 'lore', '车站'), data);
  assert.equal(currentVisual(story, 'person', '车站'), undefined);
  for (const change of [{ current: false }, { since: 1 }, { since: 3 }, { volume: 2 }, { epoch: 1 }]) {
    story.visuals = [{ ...data, ...change }];
    assert.equal(currentVisual(story, 'lore', '车站'), undefined);
  }
});

test('接管按看过的字截断，待发布的分镜和书签不覆盖旧稿', () => {
  const story = novel();
  const saved = readingCopy(story.turns, story.world);
  const book = playback(story, story.progress, undefined, saved);
  const typing = playback(story, { ...story.progress, draft: '再问一句' }, undefined, saved);
  assert.equal(typing.frames, book.frames);
  assert.equal(typing.terms, book.terms);
  assert.equal(typing.people, book.people);
  assert.deepEqual(mark(book), story.progress);
  const cut = anchor(book, 2);
  assert.deepEqual(cut, { turnId: '2', frame: 0, offset: 2 });
  const pos = { ...story.progress, turnId: '3', offset: 0, novel: true };
  const input = { requestId: '3', revision: 3, kind: 'speak' as const, text: pos.draft, anchor: cut };
  const incoming = playback(story, pos, { input, since: 1, frames: [{ text: pos.draft, speaker: '我' }] }, saved);
  assert.deepEqual(incoming.frames.map(f => f.text), ['走吧！', '门开', pos.draft]);
  assert.equal(incoming.index, 2);
  const restored = playback(story, story.progress, undefined, saved);
  assert.deepEqual(restored.frames.map(f => f.text), ['走吧！', '门开了。', '风吹进来。']);
  assert.deepEqual(durableMark(story, pos), { ...story.progress, novel: true });
  assert.equal(story.turns[1].frames[0].text, '门开了。');
});

test('卷次只显示一次，保留卷名里的文字和数字', () => {
  assert.equal(volumeCaption('第 1 卷', '第一卷：晚风'), '第一卷：晚风');
  assert.equal(volumeCaption('第 12 卷', '第 12 卷 · 远行'), '第 12 卷 · 远行');
  assert.equal(volumeCaption('第 3 卷', '第三卷胶片'), '第 3 卷 · 第三卷胶片');
  assert.equal(volumeCaption('第 3 卷', '调频101.5'), '第 3 卷 · 调频101.5');
});

test('接管原文只保留一次，首个真实回应自动出现，之后不抢翻页', () => {
  const story = novel();
  const current = { ...story.progress, turnId: '3', frame: 0, offset: 0, draft: '' };
  const input = { requestId: '3', revision: 3, kind: 'speak' as const, text: '等一等。' };
  const sent = { input, since: 1, frames: [{ speaker: '我', text: input.text }] };
  const next = followReply(current, sent);
  assert.deepEqual(next, { ...current, frame: 1 });
  const incoming = { ...sent, frames: [...sent.frames, { speaker: '向导', text: '我停下了。' }] };
  const book = playback(story, next, incoming);
  assert.equal(book.frames[book.index].text, '我停下了。');
  assert.equal(book.frames.filter(f => f.text === input.text).length, 1);
  assert.equal(followReply(next, incoming), next);
  assert.equal(followReply(story.progress, sent), story.progress);
  assert.equal(followReply(current, { ...sent, input: { ...input, kind: 'rewrite' } }), current);
});

test('重新生成只预览新稿，撤回后的书签指向仍存在的正文，保留输入和播放偏好', () => {
  const story = novel();
  const pos = { ...story.progress, frame: 1, reveal: false, speed: 1.5 };
  const input = { requestId: '3', revision: 3, kind: 'rewrite' as const, text: '' };
  const book = playback(story, pos, { input, since: 1, frames: [{ text: '原路返回。', speaker: '' }] });
  assert.deepEqual(book.frames.map(f => f.text), ['走吧！', '原路返回。']);
  const reverted = { ...story, turns: story.turns.slice(0, 1), progress: { ...story.progress, turnId: '1', offset: 0 } };
  assert.equal(afterChange(story, story, pos), pos);
  assert.deepEqual(afterChange(story, reverted, pos), { ...pos, frame: 0, offset: 0, turnId: '1' });
});

test('历史插图能回看，未读分镜、已失效形象、其他卷和定妆照不作当前背景', () => {
  const story = novel();
  const art = (id: string, turnId: string, frame: number, kind: Artwork['kind'] = 'scene'): Artwork =>
    ({ id, turnId, frame, name: '', selected: false, created: '', volume: 1, kind });
  story.artwork = [art('cover', '1', 0, 'cover'), art('new', '2', 1),
    art('portrait', '2', 0, 'portrait'), { ...art('future', '2', 0), volume: 2 }];
  assert.equal(visibleArt(story, '1', 0)?.id, 'cover');
  assert.equal(visibleArt(story, '2', 0), undefined);
  assert.equal(visibleArt(story, '2', 1)?.id, 'new');
  assert.equal(visibleArt(story, '3', 0)?.id, 'new');
  story.retired = ['new'];
  assert.equal(visibleArt(story, '2', 1), undefined);
});

test('新作默认单模型，未主动选用服务时不向独立导演或绘影发请求', () => {
  assert.equal(validOptions(newProject([]).options), false);
  const common = { name: '模型', protocol: 'test', resourceId: 'r', endpoint: 'a'.repeat(32),
    origin: 'default', referenceLimit: 0, enabled: true } as const;
  const { options } = newProject([{ ...common, kind: 'image', modelName: 'offline-image' },
    { ...common, kind: 'text', enabled: false, modelName: 'disabled' },
    { ...common, kind: 'text', modelName: 'offline' }]);
  assert.equal(options.writer?.modelName, 'offline');
  assert.equal(validOptions(options, [{ ...common, kind: 'text', modelName: 'offline', endpoint: 'b'.repeat(32) }]), false);
  assert.equal(validOptions(options), true);
  assert.equal(options.painter, null);
  assert.equal(options.director, null);
  assert.equal(validOptions({ ...options, director: { resourceId: 'r', modelName: '  ' } }), false);
});

test('抵达新地点后延续最近的画面，跨卷封面仍受永久事实限制', () => {
  const story = novel();
  story.validFrom = 1;
  story.turns[0].place = '书店';
  story.turns[1].place = '河边';
  story.turns[1].arrival = 1;
  story.artwork = [{ id: 'before', turnId: '1', frame: 0, name: '', kind: 'scene', created: '', volume: 1, selected: false }];
  assert.equal(visibleArt(story, '2', 0)?.id, 'before');
  assert.equal(visibleArt(story, '2', 1)?.id, 'before');
  story.artwork = [{ ...story.artwork[0], kind: 'cover', id: 'cover', turnId: 'previous', sequence: 1 }];
  assert.equal(visibleArt(story, '2', 0)?.id, 'cover');
  story.validFrom = 2;
  assert.equal(visibleArt(story, '2', 0), undefined);
});

test('分页后未载入的场景图按序号衔接，不能借用后面的画面', () => {
  const story = novel();
  story.turns = story.turns.slice(1);
  story.nextBefore = 2;
  story.validFrom = 1;
  const art: Artwork = { id: 'before', turnId: '1', sequence: 1, frame: 0, name: '', kind: 'scene', created: '', volume: 1, selected: false };
  story.artwork = [art, { ...art, id: 'future', turnId: '3', sequence: 3 }];
  assert.equal(visibleArt(story, '2', 0)?.id, 'before');
  story.validFrom = 2;
  assert.equal(visibleArt(story, '2', 0), undefined);
});

function station() {
  const story = novel();
  story.validFrom = 1;
  story.turns = Array.from({ length: 22 }, (_, i) => ({
    ...story.turns[1], id: String(i + 1), sequence: i + 1, imageFrom: 1,
    people: ['秦青', '林岚'], place: '东站', clock: '夜',
  }));
  const shot = (id: string, turnId: string, frame: number, display: Artwork['display']): Artwork =>
    ({ id, turnId, frame, display, name: '', selected: false, created: '', volume: 1, kind: 'scene' });
  story.artwork = [shot('empty', '1', 0, { kind: 'environment' }),
    shot('waiting', '1', 1, { kind: 'tableau', subjects: ['秦青'] })];
  return { story, shot };
}

test('同地长谈可跨二十轮，短暂动作结束后也不切回更早的空镜或合影', () => {
  const { story, shot } = station();
  story.artwork.push(shot('handoff', '21', 1, { kind: 'moment', through: 1 }));
  assert.equal(visibleArt(story, '21', 0)?.id, 'waiting');
  assert.equal(visibleArt(story, '21', 1)?.id, 'handoff');
  assert.equal(visibleArt(story, '22', 0)?.id, 'handoff');
  story.turns[21].cuts = [{ frame: 1 }];
  assert.equal(visibleArt(story, '22', 1)?.id, 'handoff');
  story.artwork.push(shot('next', '22', 1, { kind: 'environment' }));
  assert.equal(visibleArt(story, '22', 1)?.id, 'next');
  assert.equal(visibleArt(story, '22', 0)?.id, 'handoff');
});

test('换画法、离场、换景及跨昼夜都保持上一张原图，新图到达对应段落才替换', () => {
  const { story, shot } = station();
  const view = (turnId: string, frame = 0) => playback(story, { ...story.progress, turnId, frame }).picture;
  story.artwork = [shot('station', '20', 1, { kind: 'tableau', subjects: ['秦青'] }),
    shot('shop', '22', 1, { kind: 'tableau' }), shot('earlier', '20', 0, { kind: 'moment' })];
  story.turns[20].people = [];
  story.turns[21].place = '书店';
  story.turns[21].clock = '清晨';
  story.turns[21].artStyle = { preset: 'custom', detail: '水彩' };
  assert.match(view('20', 1)!, /\/images\/station$/);
  assert.equal(view('20', 1), view('21'));
  assert.equal(view('21'), view('22'));
  assert.match(view('22', 1)!, /\/images\/shop$/);
  story.retired = ['station'];
  assert.match(view('22')!, /\/images\/earlier$/);
  story.validFrom = 21;
  assert.equal(view('22'), undefined);
});

test('不沿用跨卷、未读、撤回或接管截掉的图，尚无场景图时沿用已读卷封', () => {
  const { story, shot } = station();
  story.artwork = [{ ...shot('other', '20', 0, undefined), volume: 2 }, shot('future', '22', 1, { kind: 'tableau' })];
  const progress = { ...story.progress, turnId: '22', frame: 0 };
  assert.equal(playback(story, progress).picture, undefined);
  const preview = (input: Pending['input']) =>
    playback(story, { ...progress, turnId: 'new' }, { input, since: 1, frames: [{ text: '出发。', speaker: '' }] });
  const request = { requestId: 'new', revision: 3, text: '' };
  assert.equal(preview({ ...request, kind: 'rewrite' }).picture, undefined);
  assert.equal(preview({ ...request, kind: 'speak', text: '出发。',
    anchor: { turnId: '22', frame: 1, offset: 1 } }).picture, undefined);
  story.artwork.push({ ...shot('cover', '1', 0, undefined), kind: 'cover' });
  assert.match(playback(story, progress).picture!, /\/images\/cover$/);
  story.retired = ['cover'];
  assert.equal(playback(story, progress).picture, undefined);
});

test('旧版手绘和自动动作都能原样延续到流式续写，不改变原有分镜记录', () => {
  const { story, shot } = station();
  const art = shot('manual', '21', 0, { kind: 'moment', through: 0 });
  story.artwork = [art];
  for (const drawing of ['manual', 'keyframes', 'places', 'cinema'] as const) {
    story.options.drawing = drawing;
    assert.equal(visibleArt(story, '20', 1), undefined);
    assert.equal(visibleArt(story, '21', 1)?.id, art.id);
    assert.equal(visibleArt(story, '22', 0)?.id, art.id);
    assert.equal(visibleArt(story, 'new', 0, {
      input: { requestId: 'new', revision: 3, kind: 'continue', text: '' },
      since: 1, frames: [{ text: '重新出发。', speaker: '' }],
    })?.id, art.id);
  }
  assert.deepEqual(art.display, { kind: 'moment', through: 0 });
});
