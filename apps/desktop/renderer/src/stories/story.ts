/** 选书和阅读只依赖公开的显示数据，分镜与书页共享同一正文位置。 */
export type Motif = 'tide' | 'sky' | 'eclipse' | 'court';
export interface Plan {
  title: string;
  genre: string;
  volume: string;
  scene: string;
  place: string;
  person: string;
  bond: string;
  fact: string;
  goal: string;
  premise: string;
  motif: Motif;
  opening: string;
}
export interface Frame { text: string; speaker?: string; turnId?: string; frame?: number; }
export interface Book extends Plan {
  id: string;
  artOnly: boolean;
  needsRepair?: boolean;
  finished?: boolean;
  volumeNumber?: number;
  coverUrl?: string;
  picture?: string;
  people?: string[];
  terms?: string[];
  cover?: Motif;
  frames: Frame[];
  /** 分镜下标、分镜内原文偏移、已提供的本轮末镜下标。 */
  index: number;
  offset: number;
  end: number;
  draft: string;
  novel: boolean;
  speed: number;
  reveal: boolean;
  locked: boolean;
}
export interface Shelf {
  books: Book[];
  draft: Plan | null;
  hasProject?: boolean;
  photos?: Partial<Record<Motif, string>>;
  sound: boolean;
  motion: boolean;
  night: boolean;
}

export function startBook(plan: Plan, id: string, frames: Frame[] = [{ text: plan.opening }]): Book {
  return { ...plan, id, frames, artOnly: true, index: 0, offset: 0, end: frames.length - 1,
    reveal: true, novel: false, speed: 1, draft: '', locked: false };
}

/** 选中时不改变书架次序。打开作品后才移到第一位。 */
export function visit(books: Book[], book: Book) {
  return [book, ...books.filter(row => row.id !== book.id)];
}

/** 按页换书，尾页不足时向前补齐，选中项始终在可见范围。 */
export function slots(count: number, index: number, columns = 4) {
  const first = Math.max(0, Math.min(count - columns, Math.floor(index / columns) * columns));
  return Array.from({ length: Math.min(count, columns) }, (_, i) => first + i);
}

export function advance(book: Book, nextOffset: number): Book {
  if (nextOffset < book.frames[book.index].text.length) return { ...book, offset: nextOffset };
  if (book.index >= book.end) return book;
  return { ...book, index: book.index + 1, offset: 0 };
}

/** 试阅仅翻开下一段预写的样文。自动播放不得调用此入口。 */
export function nextTurn(book: Book): Book {
  if (book.index !== book.end || book.end === book.frames.length - 1) return book;
  return { ...book, index: book.end + 1, end: book.frames.length - 1, offset: 0 };
}

/** 玩家原文独立成段。后续样文仍由玩家主动翻开，不用预写文本冒充即时回复。 */
export function takeOver(book: Book, shown = book.frames[book.index].text.length): Book {
  if (!book.draft.trim()) return book;
  const index = book.index + 1;
  const current = book.frames[book.index];
  const rest = current.text.slice(shown);
  const frames = [...book.frames.slice(0, book.index), { ...current, text: current.text.slice(0, shown) },
    { text: book.draft, speaker: '我' }, ...(rest ? [{ ...current, text: rest }] : []), ...book.frames.slice(index)];
  return { ...book, frames, index, end: book.end + (rest ? 2 : 1), draft: '', offset: 0 };
}

const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });

/** 仅测当前页，以正文偏移为锚。先按段、句分页，极长的单句也不切断字素。 */
export function pageEnd(text: string, offset: number, fits: (s: string) => boolean): number {
  if (offset >= text.length) return text.length;
  const offsets = [offset];
  let high = 16;
  for (const part of graphemes.segment(text.slice(offset))) {
    offsets.push(offset + part.index + part.segment.length);
    if (offsets.length - 1 < high) continue;
    if (!fits(text.slice(offset, offsets[high]))) break;
    high *= 2;
  }
  high = offsets.length - 1;
  if (fits(text.slice(offset, offsets[high])) && offsets[high] === text.length) return text.length;
  let low = 1;
  while (high > low) {
    const mid = Math.ceil((high + low) / 2);
    if (fits(text.slice(offset, offsets[mid]))) low = mid;
    else high = mid - 1;
  }
  const slice = text.slice(offset, offsets[low]);
  const paragraph = slice.lastIndexOf('\n') + 1;
  if (paragraph) return offset + paragraph;
  const last = [...slice.matchAll(/[。！？…]+[”」』]?/gu)].at(-1);
  return last ? offset + last.index! + last[0].length : offsets[low];
}
