import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { UiThemeProvider } from './appearance';
import { createThemeTransition, type ThemeTransitionStrategy } from './theme-transition';
import './theme-transition.css';

import { readThemePreset, syncWindowTheme } from './theme-storage';

export type ThemePreset = 'daylight' | 'nightwave';
export { readThemePreset } from './theme-storage';
type PresetContextValue = {
  preset: ThemePreset;
  select: (preset: ThemePreset) => void;
  registerTransitionStrategy: (strategy: ThemeTransitionStrategy) => () => void;
};
const PresetContext = createContext<PresetContextValue>({ preset: 'daylight', select() {}, registerTransitionStrategy: () => () => {} });
// 选择态只通知切换按钮，整棵页面在主题实际提交时才更新。
const RequestedPresetContext = createContext<ThemePreset>('daylight');
export function useRequestedPreset() { return useContext(RequestedPresetContext); }

export function ThemePresetProvider({ children }: { children: ReactNode }) {
  const [preset, setPreset] = useState<ThemePreset>(readThemePreset);
  const [requestedPreset, setRequestedPreset] = useState(preset);
  const transition = useRef<ReturnType<typeof createThemeTransition> | undefined>(undefined);
  const strategy = useRef<ThemeTransitionStrategy | undefined>(undefined);
  useLayoutEffect(() => {
    document.documentElement.dataset.uiPreset = preset;
    return () => { delete document.documentElement.dataset.uiPreset; };
  }, [preset]);
  useEffect(() => {
    const restored = readThemePreset();
    // 初次挂载同步系统标题栏。后续等页面过渡落定，只提交最终选中的颜色。
    syncWindowTheme(restored);
    const controller = createThemeTransition(restored, next => {
      flushSync(() => setPreset(next));
    }, strategy.current, syncWindowTheme);
    transition.current = controller;
    return () => { controller.dispose(); transition.current = undefined; };
  }, []);
  const select = useCallback((next: ThemePreset) => {
    setRequestedPreset(next);
    transition.current?.select(next);
  }, []);
  const registerTransitionStrategy = useCallback((next: ThemeTransitionStrategy) => {
    strategy.current = next;
    transition.current?.setStrategy(next);
    return () => {
      if (strategy.current !== next) return;
      strategy.current = undefined;
      transition.current?.setStrategy(undefined);
    };
  }, []);
  const value = useMemo(() => ({ preset, select, registerTransitionStrategy }), [preset, select, registerTransitionStrategy]);
  const themed = useMemo(() => <UiThemeProvider theme="xiacheng" preset={preset}>{children}</UiThemeProvider>, [children, preset]);
  return <PresetContext.Provider value={value}>
    <RequestedPresetContext.Provider value={requestedPreset}>
      {themed}
    </RequestedPresetContext.Provider>
  </PresetContext.Provider>;
}

export function useThemePreset() { return useContext(PresetContext); }

/** 页面在自身生命周期内注册外观策略，不增加主题状态或业务副作用。 */
export function useThemeTransitionStrategy(strategy: ThemeTransitionStrategy) {
  const register = useContext(PresetContext).registerTransitionStrategy;
  useLayoutEffect(() => register(strategy), [register, strategy]);
}
