import type { ThemePreset } from './presets';

const LEAVES = [
  { size: 40, delay: 0, from: [.96, .13], across: [.67, .39], end: [.17, .82], turn: -18 },
  { size: 29, delay: .10, from: [.98, .27], across: [.73, .48], end: [.24, .96], turn: 8 },
  { size: 24, delay: .19, from: [.87, .04], across: [.61, .31], end: [.13, .78], turn: -38 },
] as const;

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/** 沿用旧版手绘叶形；天气装饰只占窗景实际画幅。 */
export function createThemeWeather(shell: HTMLElement, preset: ThemePreset) {
  const scene = shell.querySelector<HTMLImageElement>('.home-scene-background');
  if (!scene?.naturalWidth || !scene.naturalHeight) return;
  const rect = scene.getBoundingClientRect();
  const scale = Math.min(rect.width / scene.naturalWidth, rect.height / scene.naturalHeight);
  if (scale <= 0) return;
  const width = scene.naturalWidth * scale;
  const height = scene.naturalHeight * scale;
  const element = document.createElement('div');
  element.className = 'theme-weather';
  element.dataset.uiPalette = 'xiacheng';
  element.dataset.uiPreset = preset;
  Object.assign(element.style, {
    left: `${rect.left + (rect.width - width) / 2}px`,
    top: `${rect.top + (rect.height - height) / 2}px`,
    width: `${width}px`, height: `${height}px`,
  });

  if (preset === 'daylight') {
    const glow = document.createElement('div');
    glow.className = 'theme-dawn';
    element.append(glow);
    return {
      element,
      play(duration: number) {
        return [glow.animate([
          { opacity: 0, transform: 'scale(.85)' },
          { opacity: .75, transform: 'scale(1)', offset: .46 },
          { opacity: 0, transform: 'scale(1.1)' },
        ], { duration, fill: 'both' })];
      },
    };
  }

  const leaves = LEAVES.map(({ size }) => {
    const leaf = document.createElement('span');
    leaf.className = 'theme-leaf';
    const art = document.createElementNS(SVG_NAMESPACE, 'svg');
    art.setAttribute('viewBox', '0 0 48 72');
    art.setAttribute('height', String(size));
    art.setAttribute('width', String(size * 2 / 3));
    const shape = document.createElementNS(SVG_NAMESPACE, 'path');
    shape.setAttribute('d', 'M25 4C18 12 3 19 6 38c2 14 14 18 17 29 3-12 20-19 19-35C41 17 28 13 25 4Z');
    const vein = document.createElementNS(SVG_NAMESPACE, 'path');
    vein.setAttribute('d', 'M24 63c-4-19-1-35 1-51M23 42l-9-9m10 0 9-10M23 51l11-11');
    art.append(shape, vein);
    leaf.append(art);
    element.append(leaf);
    return leaf;
  });
  return {
    element,
    play(duration: number) {
      return leaves.map((leaf, index) => {
        const { from, across, end, turn, delay } = LEAVES[index]!;
        const pose = ([x, y]: readonly [number, number], angle: number, roll: number) =>
          `translate(${x * width}px,${y * height}px) translate(-50%,-50%) rotate(${angle}deg) scaleX(${roll})`;
        return leaf.animate([
          { opacity: 0, transform: pose(from, turn, .7), easing: 'ease-out' },
          { opacity: .9, transform: pose([across[0] + .15, across[1] - .11], turn + 24, .87), offset: .2 },
          { opacity: 1, transform: pose(across, turn + 58, 1), offset: .46, easing: 'ease-in-out' },
          { opacity: .84, transform: pose([end[0] + .12, end[1] - .08], turn + 104, .72), offset: .81 },
          { opacity: 0, transform: pose(end, turn + 136, .95) },
        ], { duration: duration * (1 - delay), delay: duration * delay, fill: 'both' });
      });
    },
  };
}
