import neutral from '../assets/scene-backgrounds/neutral.webp';
import tide from './tide.svg?raw';
import sky from './sky.svg?raw';
import eclipse from './eclipse.svg?raw';
import type { Book, Motif, Shelf } from './story';

const drawings = { tide, sky, eclipse };
const svg = (source: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source);
export const covers: Record<Motif, { label: string; graphic: string }> = {
  tide: { label: '灯塔', graphic: svg(tide) },
  sky: { label: '列车', graphic: svg(sky) },
  eclipse: { label: '日食', graphic: svg(eclipse) },
};

/** 只换内置插画的天空色阶。作品改名和昼夜切换不影响封面，卷次改变时保留意象。 */
export function localArt(motif: Motif, id: string, volume?: number) {
  if (!volume) return covers[motif].graphic;
  let seed = 0;
  for (const letter of id) seed = (Math.imul(seed, 31) + letter.charCodeAt(0)) >>> 0;
  const hue = (seed % 360 + 137 * (volume - 1)) % 360;
  const stops = [`hsl(${hue}, 49%, 16%)`, `hsl(${hue + 9}, 42%, 37%)`, `hsl(${hue + 21}, 50%, 68%)`,
    `hsl(${hue}, 45%, 18%)`];
  if (motif !== 'tide') stops.splice(3, 0, 'hsl(37, 87%, 78%)');
  let i = 0;
  const art = drawings[motif].replace(/<linearGradient[\s\S]*?<\/linearGradient>/, gradient =>
    gradient.replace(/stop-color="[^"]+"/g, match => i < stops.length ? 'stop-color="' + stops[i++] + '"' : match));
  return svg(art);
}

export function fallbackArt(image: HTMLImageElement, local: string) {
  if (image.getAttribute('src') !== local) image.src = local;
}

export function readingFallback(book: Book) {
  return book.artOnly && book.frames.length ? neutral : localArt(book.motif, book.id, book.volumeNumber);
}

export function imageOf(book: Book, shelf: Shelf) {
  return book.picture || (book.artOnly ? undefined : shelf.photos?.[book.motif]) || readingFallback(book);
}
export function artCover(book: Book, shelf: Shelf) {
  return book.coverUrl || (book.cover ? covers[book.cover].graphic : book.artOnly
    ? localArt(book.motif, book.id, book.volumeNumber) : imageOf(book, shelf));
}
