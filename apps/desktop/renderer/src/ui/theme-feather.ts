import type { ThemeTransitionStrategy } from './theme-transition';
import { readMotionTime } from './motion';
import { remainingThemeTime } from './theme-deadline';
import { createThemeWeather } from './theme-weather';

/** 柔边在旧画面外侧起步，完整越过视口后离场。画面反向等距移动，文字始终留在原位。 */
function sweep(root: HTMLElement, height: number, duration: number) {
  const { themeScene, themeSweep } = root.dataset;
  const downward = themeScene !== 'conversation' && themeSweep === 'dusk';
  const distance = downward ? [100 - height, 100] : [0, -height];
  if (themeScene === 'conversation' && themeSweep === 'dawn') distance.reverse();
  const move = (pseudoElement: string, direction: number) => root.animate(
    distance.map(y => ({ transform: `translateY(${direction * y}vh)` })),
    { pseudoElement, duration, easing: 'linear', fill: 'both' },
  );
  return [move('::view-transition-group(root)', 1), move('::view-transition-old(root)', -1)];
}

export const featherThemeTransition: ThemeTransitionStrategy = ({ startedAt, to, commit, finish, isCurrent }) => {
  const shell = document.querySelector<HTMLElement>('.studio-shell');
  if (!shell || !document.startViewTransition) return;
  const root = document.documentElement;
  const deadline = Math.min(550, readMotionTime(shell, '--nd-semantic-motion-theme-total', 550)) - 48;
  const reveal = readMotionTime(shell, '--nd-semantic-motion-theme-reveal', 400);
  const prepare = readMotionTime(shell, '--nd-semantic-motion-stagger-fine', 16);
  if (!reveal || remainingThemeTime(startedAt, deadline) === 0) return;

  const page = shell.dataset.page;
  const weather = page === 'home' ? createThemeWeather(shell, to) : undefined;
  const stage = page === 'conversation' ? shell.querySelector('.dialogue-stage')?.getBoundingClientRect() : null;
  const animations: Animation[] = [];
  let view: ViewTransition | undefined;
  let timer = 0;
  let frame = 0;
  const navigation = new MutationObserver(() => { if (shell.dataset.page !== page) finish(); });
  const cleanup = () => {
    navigation.disconnect();
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    window.removeEventListener('resize', finish);
    view?.skipTransition();
    for (const animation of animations) animation.cancel();
    weather?.element.remove();
    root.style.removeProperty('--theme-height');
    root.style.removeProperty('--theme-spot-x');
    delete root.dataset.themeScene;
    delete root.dataset.themeSweep;
    delete root.dataset.themeReady;
    delete root.dataset.switching;
  };

  try {
    root.dataset.switching = '';
    root.dataset.themeScene = page === 'home' || page === 'conversation' ? page : 'paper';
    root.dataset.themeSweep = to === 'nightwave' ? 'dusk' : 'dawn';
    // 多出的高度容纳弧面和柔边，无需每帧重算或重绘渐变。
    const height = page === 'home' ? 164 : page === 'conversation' ? 166 : 116;
    root.style.setProperty('--theme-height', `${height}vh`);
    if (stage?.width) root.style.setProperty('--theme-spot-x', `${stage.left + stage.width / 2}px`);

    view = document.startViewTransition(() => {
      if (!isCurrent()) return;
      root.dataset.themeReady = '';
      commit(to);
      if (weather) {
        weather.element.setAttribute('aria-hidden', 'true');
        document.body.append(weather.element);
      }
    });
    navigation.observe(shell, { attributes: true, attributeFilter: ['data-page'] });
    window.addEventListener('resize', finish);
    timer = window.setTimeout(finish, remainingThemeTime(startedAt, deadline));
    void view.ready.then(() => {
      if (!isCurrent()) return;
      const remaining = remainingThemeTime(startedAt, deadline);
      if (!remaining) { finish(); return; }
      const duration = Math.min(reveal, remaining);
      animations.push(...sweep(root, height, duration));
      if (weather) animations.push(...weather.play(duration));

      // ready 表示快照已建立，底图可能还在上传。先显示静止的首帧，防止首屏直接跳过一段路程。
      for (const animation of animations) animation.pause();
      const playAt = performance.now() + prepare;
      const play = () => {
        if (!isCurrent()) return;
        if (performance.now() < playAt) { frame = requestAnimationFrame(play); return; }
        const budget = remainingThemeTime(startedAt, deadline);
        if (budget < prepare) { finish(); return; }
        const rate = Math.max(1, duration / budget);
        for (const animation of animations) {
          animation.playbackRate = rate;
          animation.play();
        }
      };
      frame = requestAnimationFrame(play);
      // 在浏览器撤下快照之前恢复反向选择，避免短暂露出未选中的主题。
      void Promise.all(animations.map(animation => animation.finished)).then(finish, finish);
    }).catch(finish);
    void view.finished.then(finish, finish);
    return Object.assign(cleanup, {
      redirect(next: typeof to) {
        const lead = animations[0];
        if (!lead?.currentTime || lead.playState !== 'running') return false;
        for (const animation of animations) animation.updatePlaybackRate(next === to ? 1 : -1);
        window.clearTimeout(timer);
        timer = window.setTimeout(finish, deadline);
        return true;
      },
    });
  } catch {
    cleanup();
    return;
  }
};
