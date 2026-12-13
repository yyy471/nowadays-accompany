import { useThemeTransitionStrategy } from './presets';
import { featherThemeTransition } from './theme-feather';
import { announceLive } from './live-announcer';
import type { ThemeTransitionStrategy } from './theme-transition';

const configThemeTransition: ThemeTransitionStrategy = request => featherThemeTransition(request);
configThemeTransition.onSettled = preset => announceLive(`已切换到${preset === 'nightwave' ? '夜间' : '日间'}`);

/** 只在两个配置页可见时接管主题，其他页面保留各自策略。 */
export function ConfigThemeTransition() {
  useThemeTransitionStrategy(configThemeTransition);
  return null;
}
