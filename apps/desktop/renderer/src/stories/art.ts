import light from './tide.svg';
import railway from './sky.svg';
import eclipse from './eclipse.svg';
import type { Book, Motif, Shelf } from './story';

export const covers: Record<Motif, { label: string; graphic: string }> = {
  tide: { label: '灯塔', graphic: light },
  sky: { label: '列车', graphic: railway },
  eclipse: { label: '日食', graphic: eclipse },
};
export function imageOf(book: Book, shelf: Shelf) {
  return book.picture || (book.artOnly ? undefined : shelf.photos?.[book.motif]) || covers[book.motif].graphic;
}
export function artCover(book: Book, shelf: Shelf) {
  return book.coverUrl || (book.cover ? covers[book.cover].graphic : imageOf(book, shelf));
}
