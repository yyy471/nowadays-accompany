import { artPath, type Artwork, type Bookmark, type StoryCard, type StoryDetail, type StoryFrame, type TurnInput } from './story-api';
import type { Book, Frame, Shelf } from './story';

export type Appearance = Pick<Shelf, 'motion' | 'sound' | 'night'>;
export interface Pending {
  input: TurnInput;
  since: number;
  frames: StoryFrame[];
}
/** 原句在提交时已显示。首段回复接续它，后面的段落仍由读者翻页。 */
export function followReply(current: Bookmark, pending: Pending): Bookmark {
  const { input, frames } = pending;
  if (!frames.length) return { ...current, turnId: input.requestId, frame: 0, offset: 0 };
  if (frames.length === 1 && input.kind === 'speak' && current.turnId === input.requestId &&
      current.frame === 0 && frames[0].text === input.text) {
    return { ...current, frame: 1, offset: 0 };
  }
  return current;
}

export type Anchor = NonNullable<TurnInput['anchor']>;

/** 旧卷名可能已经带有卷次，仅合并阅读页标题，不改作品原名。 */
export function volumeCaption(volume: string, scene: string) {
  return /^第\s*[一二三四五六七八九十百千〇零两0-9]+\s*卷(?:[\s·：:、—-]|$)/u.test(scene) ? scene :
    [volume, scene].filter(Boolean).join(' · ');
}

export function poster(card: StoryCard): Book {
  return {
    id: card.id, volumeNumber: card.volumeNumber ?? 1, title: card.title, genre: card.genre, motif: card.motif, needsRepair: card.needsRepair, finished: card.finished,
    coverUrl: card.cover ? artPath(card.id, card.cover) : undefined, artOnly: true, scene: '', volume: '',
    person: '', place: '', fact: '', goal: '', bond: '', premise: card.premise ?? '', opening: '', frames: [],
    locked: false, index: 0, end: 0, offset: 0, speed: 1, reveal: true, draft: '', novel: false,
  };
}

export function mark(book: Book): Bookmark {
  const { draft, novel, speed, reveal, offset } = book;
  const { turnId, frame } = book.frames[book.index];
  return { turnId: turnId!, frame: frame!, draft, novel, speed, reveal, offset };
}

export function anchor(book: Book, end: number): Anchor {
  const frame = book.frames[book.index];
  return { turnId: frame.turnId!, frame: frame.frame!, offset: end };
}

/** 整卷正文和词条只随正式内容更新。预览接管时只改副本，失败后仍能恢复原文。 */
export function readingCopy(turns: StoryDetail['turns'], world: StoryDetail['world']) {
  return {
    frames: turns.flatMap(t => t.frames.map((f, frame) => ({ ...f, turnId: t.id, frame }))),
    people: world.people.map(p => p.name),
    terms: [world.place, ...world.lore.map(entry => entry.title)].filter(Boolean),
  };
}

function flatten(story: StoryDetail, saved: Frame[], pending?: Pending): Frame[] {
  if (!pending?.frames.length) return saved;
  const frames = saved.slice();
  const turns = story.turns;
  const { input } = pending;
  const cut = input.anchor;
  if (input.kind === 'rewrite') frames.splice(-turns.at(-1)!.frames.length);
  else if (cut && turns.at(-1)?.volume === story.volumes.length) {
    const pos = frames.findIndex(v => v.turnId === cut.turnId && v.frame === cut.frame);
    if (pos >= 0) {
      frames.splice(pos + 1);
      frames[pos] = { ...frames[pos], text: frames[pos].text.slice(0, cut.offset) };
    }
  }
  return frames.concat(pending.frames.map((f, frame) => ({ ...f, turnId: input.requestId, frame })));
}

/** 只在已公开的时间范围内显示当前资料。仅供查看的授权也可在本地展示。 */
export function currentVisual(story: StoryDetail, target: 'person' | 'hero' | 'lore', subject: string) {
  const cursor = story.turns.find(t => t.id === story.progress.turnId);
  if (!cursor) return;
  return story.visuals?.find(v => v.current && v.target === target && v.subject === subject &&
    v.since >= story.validFrom && v.since <= cursor.sequence && v.volume <= cursor.volume && v.epoch === (story.visualEpoch ?? 0));
}

/** 阅读时固定显示已读范围内最近的原画。分镜是否过期只影响后台是否需要绘制新图。 */
export function visibleArt(story: StoryDetail, turnId: string, frame: number, pending?: Pending): Artwork | undefined {
  const { turns, artwork, retired } = story;
  const current = turns.find(t => t.id === turnId);
  const cut = !current ? pending?.input.anchor : undefined;
  const target = current ?? (cut ? turns.find(t => t.id === cut.turnId) :
    turns.at(pending?.input.kind === 'rewrite' ? -2 : -1));
  if (!target) return;
  const line = current ? frame : cut?.frame ?? target.frames.length - 1;
  const floor = !current || current === turns.at(-1) ? story.validFrom : current.imageFrom ?? 1;
  const volume = story.volumes.at(-1)!;
  const order = new Map(turns.map(t => [t.id, t.sequence]));
  let recent: Artwork | undefined;
  let position = -1;
  let cover: Artwork | undefined;
  for (const art of artwork) {
    if (art.volume !== volume.number || retired?.includes(art.id)) continue;
    const sequence = order.get(art.turnId);
    if (sequence === undefined) {
      if (art.kind === 'cover' && art.id === volume.cover && art.sequence !== undefined &&
          art.sequence >= floor && art.sequence < target.sequence) cover = art;
      continue;
    }
    if (sequence < floor || sequence > target.sequence) continue;
    if (sequence === target.sequence && (art.frame > line ||
        (cut && art.frame === line && cut.offset < target.frames[line].text.length))) continue;
    if (art.kind === 'cover' && art.id === volume.cover && art.turnId === turns[0].id && art.frame === 0) cover = art;
    // 按故事位置选择。较早分镜的图即使更晚返回，也不覆盖新的画面。
    if (art.kind === 'scene' && (!recent || sequence > position || (sequence === position && art.frame >= recent.frame))) {
      recent = art;
      position = sequence;
    }
  }
  return recent ?? cover;
}

export function playback(story: StoryDetail, progress: Bookmark, pending?: Pending,
  saved = readingCopy(story.turns, story.world)): Book {
  const frames = flatten(story, saved.frames, pending);
  const at = frames.findIndex(f => f.turnId === progress.turnId && f.frame === progress.frame);
  const index = at < 0 ? frames.length - 1 : at;
  const current = frames[index];
  const volume = story.volumes.at(-1)!;
  const { world } = story;
  const picture = visibleArt(story, current.turnId!, current.frame!, pending);
  const { people, terms } = saved;
  const person = world.people.find(p => p.present);
  return {
    ...story.page, id: story.id, volumeNumber: volume.number, artOnly: true, frames, people,
    coverUrl: volume.cover ? artPath(story.id, volume.cover) : undefined,
    picture: picture && artPath(story.id, picture.id), terms,
    volume: '第 ' + volume.number + ' 卷', scene: volume.title, person: person?.name ?? '', place: world.place,
    fact: world.background, goal: world.focus, bond: person?.bond ?? '', opening: frames[0].text, locked: false,
    index, end: frames.length - 1, draft: progress.draft, offset: progress.offset < current.text.length ? progress.offset : 0,
    reveal: progress.reveal, novel: progress.novel, speed: progress.speed,
  };
}

/** 临时分镜不会作为书签写入。断流时原进度可继续使用。 */
export function durableMark(story: StoryDetail, current: Bookmark) {
  const { draft, reveal, speed, novel } = current;
  return story.turns.some(t => t.id === current.turnId) ? current : { ...story.progress, draft, reveal, speed, novel };
}

export function afterChange(before: StoryDetail, after: StoryDetail, current: Bookmark) {
  const { draft, reveal, speed, novel } = current;
  const intact = before.volumes.length === after.volumes.length &&
    after.turns.some(t => t.id === current.turnId && t.frames[current.frame]?.text.length > current.offset);
  return intact ? current : { ...after.progress, draft, reveal, speed, novel };
}
