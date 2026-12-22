import neutral from './art/quiet.webp';
import tide from './art/forest.webp';
import sky from './art/train.webp';
import eclipse from './art/stars.webp';
import court from './art/campus.webp';
import type { Book, Motif, Shelf } from './story';

export const covers: Record<Motif, { label: string; graphic: string }> = {
  tide: { label: '雾中灯塔', graphic: tide },
  sky: { label: '海岸列车', graphic: sky },
  eclipse: { label: '群星之间', graphic: eclipse },
  court: { label: '夏日庭院', graphic: court },
};

/** 作品已选意象跨卷沿用。实际场景只显示已读原画，不把封面当成剧情现场。 */
export function localArt(motif: Motif) {
  return covers[motif].graphic;
}

export function fallbackArt(image: HTMLImageElement, local: string) {
  if (image.getAttribute('src') !== local) image.src = local;
}

export function readingFallback(book: Book) {
  return book.artOnly && book.frames.length ? neutral : localArt(book.motif);
}

export function imageOf(book: Book, shelf: Shelf) {
  return book.picture || (book.artOnly ? undefined : shelf.photos?.[book.motif]) || readingFallback(book);
}
export function artCover(book: Book, shelf: Shelf) {
  return book.coverUrl || (book.cover ? covers[book.cover].graphic : book.artOnly
    ? localArt(book.motif) : imageOf(book, shelf));
}
