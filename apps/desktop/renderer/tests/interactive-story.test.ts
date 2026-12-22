import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { afterChange, anchor, durableMark, mark, playback, visibleArt } from '../src/stories/playback';
import { newProject, validOptions } from '../src/stories/preferences';
import type { Artwork, StoryDetail, StoryTurn } from '../src/stories/story-api';

function novel(): StoryDetail {
  function turn(sequence: number, lines: string[]): StoryTurn {
    return { id: String(sequence), sequence, volume: 1, imageFrom: sequence, action: '', people: [],
      clock: '', place: '', summary: '', focus: '', created: '', frames: lines.map(text => ({ text, speaker: '' })) };
  }
  return {
    id: 'book', revision: 3, validFrom: 2, artwork: [], painting: 0, interrupted: false, imageError: null,
    finished: false, changes: [], world: { clock: '', place: '', visual: '', focus: '', party: '',
      background: '', summary: '', people: [], lore: [], facts: [] }, options: newProject([]).options,
    page: { title: '一本书', protagonist: '我', premise: '', genre: '随笔', motif: 'tide' },
    costs: { requests: 0, images: 0, automatic: 0, input: 0, output: 0, actualUsd: null, estimatedUsd: null, unknown: 0 },
    volumes: [{ number: 1, title: '归途', outline: '', chronicle: '', cover: 'cover' }],
    progress: { turnId: '2', frame: 0, offset: 1, draft: '  想说\n  的话', speed: 1, novel: false, reveal: true },
    turns: [turn(1, ['走吧！']), turn(2, ['门开了。', '风吹进来。'])],
  };
}

test('接管按看过的字截断，待发布的分镜和书签不覆盖旧稿', () => {
  const story = novel();
  const book = playback(story, story.progress);
  assert.deepEqual(mark(book), story.progress);
  const cut = anchor(book, 2);
  assert.deepEqual(cut, { turnId: '2', frame: 0, offset: 2 });
  const pos = { ...story.progress, turnId: '3', offset: 0, novel: true };
  const input = { requestId: '3', revision: 3, kind: 'speak' as const, text: pos.draft, anchor: cut };
  const incoming = playback(story, pos, { input, since: 1, frames: [{ text: pos.draft, speaker: '我' }] });
  assert.deepEqual(incoming.frames.map(f => f.text), ['走吧！', '门开', pos.draft]);
  assert.equal(incoming.index, 2);
  assert.deepEqual(durableMark(story, pos), { ...story.progress, novel: true });
  assert.equal(story.turns[1].frames[0].text, '门开了。');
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
  const { options } = newProject([{ name: '模型', protocol: 'test', resourceId: 'r', modelName: 'offline' }]);
  assert.equal(validOptions(options), true);
  assert.equal(options.painter, null);
  assert.equal(options.director, null);
  assert.equal(validOptions({ ...options, director: { resourceId: 'r', modelName: '  ' } }), false);
});
