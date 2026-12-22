import { artPath, type Artwork, type Bookmark, type StoryCard, type StoryDetail, type StoryFrame, type TurnInput } from './story-api';
import type { Book, Frame, Shelf } from './story';

export type Appearance = Pick<Shelf, 'motion' | 'sound' | 'night'>;
export interface Pending {
  input: TurnInput;
  since: number;
  frames: StoryFrame[];
}
export type Anchor = NonNullable<TurnInput['anchor']>;

export function poster(card: StoryCard): Book {
  return {
    id: card.id, volumeNumber: card.volumeNumber ?? 1, title: card.title, genre: card.genre, motif: card.motif, needsRepair: card.needsRepair,
    coverUrl: card.cover ? artPath(card.id, card.cover) : undefined, artOnly: true, scene: '', volume: '',
    person: '', place: '', fact: '', goal: '', bond: '', premise: '', opening: '', frames: [],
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

export function visibleArt(story: StoryDetail, turnId: string, frame: number): Artwork | undefined {
  const turn = story.turns.find(t => t.id === turnId);
  const volume = story.volumes.at(-1)!;
  const floor = !turn || turn.id === story.turns.at(-1)!.id ? story.validFrom : turn.imageFrom ?? 1;
  const order = new Map(story.turns.map(t => [t.id, t.sequence]));
  const locations = new Map(story.turns.map((t, i) => [t.id, { turn: t, previous: story.turns[i - 1] }]));
  function location(id: string, index: number) {
    const source = locations.get(id);
    if (!source) return undefined;
    const { turn: reading, previous } = source;
    return index < (reading.arrival ?? 0) ? previous?.place : reading.place;
  }
  const here = location(turnId, frame) ?? story.turns.at(-1)?.place;
  const valid = (art: Artwork) => {
    if (art.volume !== volume.number || story.retired?.includes(art.id)) return false;
    const there = location(art.turnId, art.frame);
    if (art.kind === 'scene' && there && here && there !== here) return false;
    const seq = order.get(art.turnId) ?? art.sequence ?? -1;
    return seq >= floor && (!turn || seq < turn.sequence || (seq === turn.sequence && art.frame <= frame));
  };
  const scenes = story.artwork.filter(a => a.kind === 'scene' && valid(a));
  scenes.sort((a, b) => (order.get(a.turnId)! - order.get(b.turnId)!) || (a.frame - b.frame));
  return scenes.at(-1) ?? story.artwork.find(a => a.id === volume.cover && valid(a));
}

export function playback(story: StoryDetail, progress: Bookmark, pending?: Pending,
  saved = readingCopy(story.turns, story.world)): Book {
  const frames = flatten(story, saved.frames, pending);
  const at = frames.findIndex(f => f.turnId === progress.turnId && f.frame === progress.frame);
  const index = at < 0 ? frames.length - 1 : at;
  const current = frames[index];
  const volume = story.volumes.at(-1)!;
  const { world } = story;
  const art = visibleArt(story, current.turnId!, current.frame!);
  const { people, terms } = saved;
  const person = world.people.find(p => p.present);
  return {
    ...story.page, id: story.id, volumeNumber: volume.number, artOnly: true, frames, people,
    coverUrl: volume.cover ? artPath(story.id, volume.cover) : undefined,
    picture: art && artPath(story.id, art.id), terms,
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
