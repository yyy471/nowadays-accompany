import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useUiAppearance } from './appearance';
import { applyMotionPreference, readMotionPreference, type MotionPreference } from '../preferences';
export { applyMotionPreference, readMotionPreference, type MotionPreference } from '../preferences';

export type MotionPolicy = {
  /** 本机保存的偏好；system 跟随系统。 */
  preference: MotionPreference;
  /** 有效结论：reduced 直接终态，full 覆盖系统减少动效。 */
  reduced: boolean;
  /** 强制颜色下装饰材质关闭，但不改写选中、焦点与文字。 */
  forcedColors: boolean;
};

export type MotionPreferenceController = MotionPolicy & {
  select: (preference: MotionPreference) => void;
};

export type MotionScope = ReturnType<typeof createMotionScope>;
export type MotionRunOptions = {
  duration: number;
  easing?: string;
  delay?: number;
  fill?: FillMode;
  /** 同一元素同一用途只保留一个活动动画；新动画取消旧动画。 */
  slot?: string;
};

const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';
const FORCED_COLORS_QUERY = '(forced-colors: active)';

export function resolveMotionPolicy(
  preference: MotionPreference,
  systemReduced: boolean,
  forcedColors = false
): MotionPolicy {
  return {
    preference,
    reduced: preference === 'reduced' || (preference === 'system' && systemReduced),
    forcedColors
  };
}

/**
 * 局部 reduced 是不可解除的下限；局部 full 不能覆盖用户/系统已有的 reduced。
 * 仅全局 full 可以覆盖系统 reduce，避免页面局部声明绕过关效偏好。
 */
export function applyScopedMotionPolicy<T extends MotionPolicy>(base: T, local?: 'reduced' | 'full'): T {
  if (local !== 'reduced' || base.reduced) return base;
  return { ...base, reduced: true } as T;
}

/** 读取CSS时间值；生产压缩后可能写作 .4s，WAAPI统一使用毫秒。 */
export function readCssTime(value: string | null | undefined, fallback = 0): number {
  if (!value) return fallback;
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(ms|s)$/.exec(value.trim());
  if (!match) return fallback;
  const amount = Number.parseFloat(match[1] as string);
  return match[2] === 'ms' ? amount : amount * 1000;
}

export function readMotionValue(element: Element | null | undefined, variable: string, fallback: string): string {
  if (!element || typeof getComputedStyle !== 'function') return fallback;
  const value = getComputedStyle(element).getPropertyValue(variable).trim();
  return value || fallback;
}

export function readMotionTime(element: Element | null | undefined, variable: string, fallback: number): number {
  return readCssTime(readMotionValue(element, variable, ''), fallback);
}

export function readMotionPx(element: Element | null | undefined, variable: string, fallback: number): number {
  const value = readMotionValue(element, variable, '');
  const amount = Number.parseFloat(value);
  return Number.isFinite(amount) ? amount : fallback;
}

const motionDurations = { micro: [120, 90], component: [220, 160], page: [360, 260] } as const;
export type MotionTier = keyof typeof motionDurations;
export type MotionPhase = 'enter' | 'exit';
export type MotionTiming = { duration: number; easing: string };

/** 同一档位的进入和退出分别读取语义令牌；令牌缺失时仍沿用档位的默认值。 */
export function readMotionTiming(element: Element, tier: MotionTier, phase: MotionPhase): MotionTiming {
  const exiting = phase === 'exit';
  const ease = exiting ? 'in' : 'out';
  return {
    duration: readMotionTime(element, `--nd-semantic-motion-${tier}${exiting ? '-exit' : ''}`, motionDurations[tier][exiting ? 1 : 0]),
    easing: readMotionValue(element, `--nd-semantic-motion-ease-${ease}`, `ease-${ease}`)
  };
}

const motionOffsets = {
  menu: ['--nd-semantic-motion-detail-page-offset', 4],
  modalX: ['--nd-component-motion-modal-offset-x', 18],
  modalY: ['--nd-component-motion-modal-offset-y', 12],
} as const;

export function readMotionOffset(element: Element, name: keyof typeof motionOffsets): number {
  const [variable, fallback] = motionOffsets[name];
  return readMotionPx(element, variable, fallback);
}

export function skipsMotion(reduced: boolean, hidden = typeof document !== 'undefined' && document.hidden): boolean {
  return reduced || hidden;
}

/**
 * 组件实例持有的动画集合：完成、取消或卸载时统一收束。
 * 不保存到模块顶层；调用方负责把返回值限制在自己的生命周期内。
 */
export function createMotionScope() {
  const ownedAnimations = new Map<Animation, { element: Element; slot?: string }>();
  const slots = new Map<Element, Map<string, Animation>>();
  function release(animation: Animation): void {
    const owned = ownedAnimations.get(animation);
    if (!owned) return;
    ownedAnimations.delete(animation);
    const elementSlots = slots.get(owned.element);
    if (owned.slot && elementSlots?.get(owned.slot) === animation) elementSlots.delete(owned.slot);
    if (elementSlots?.size === 0) slots.delete(owned.element);
  }
  function cancel(animation: Animation): void {
    if (!ownedAnimations.has(animation)) return;
    release(animation);
    animation.cancel();
  }
  function cancelSlot(element: Element, slot: string): void {
    const previous = slots.get(element)?.get(slot);
    if (previous) cancel(previous);
  }
  function run(element: Element, frames: Keyframe[] | PropertyIndexedKeyframes, options: MotionRunOptions): Animation {
    const { slot, duration, delay = 0, easing, fill } = options;
    if (slot) cancelSlot(element, slot);
    const animation = element.animate(frames, { duration, delay, easing, fill });
    ownedAnimations.set(animation, { element, slot });
    if (slot) {
      let elementSlots = slots.get(element);
      if (!elementSlots) {
        elementSlots = new Map();
        slots.set(element, elementSlots);
      }
      elementSlots.set(slot, animation);
    }
    void animation.finished.then(() => {
      // 正向填充需要保留到宿主切换终态，直到同槽替换或实例清理才会取消。
      if (fill !== 'both' && fill !== 'forwards') release(animation);
    }, () => release(animation));
    return animation;
  }
  return {
    run,
    transition(element: Element, frames: Keyframe[] | PropertyIndexedKeyframes, options: MotionTiming & {
      slot: string; fill?: FillMode; reduced?: boolean;
    }): Animation | null {
      if (skipsMotion(options.reduced ?? false) || options.duration <= 0) {
        cancelSlot(element, options.slot);
        return null;
      }
      return run(element, frames, options);
    },
    cancel,
    cancelAll(): void {
      for (const animation of ownedAnimations.keys()) cancel(animation);
    },
    get size(): number { return ownedAnimations.size; }
  };
}

const defaultPolicy: MotionPreferenceController = {
  ...resolveMotionPolicy('system', false),
  select() {}
};

const MotionPolicyContext = createContext<MotionPreferenceController>(defaultPolicy);

function readEnvironment(override?: MotionPreference): MotionPolicy {
  if (typeof window === 'undefined' || typeof document === 'undefined') return resolveMotionPolicy(override ?? 'system', false);
  const attribute = document.documentElement.dataset.motion;
  const stored: MotionPreference = attribute === 'reduced' || attribute === 'full' ? attribute : readMotionPreference();
  return resolveMotionPolicy(
    override ?? stored,
    window.matchMedia(REDUCED_QUERY).matches,
    window.matchMedia(FORCED_COLORS_QUERY).matches
  );
}

/**
 * 全局动效策略独立于页面主题作用域；Portal与排队确认继承同一结论。
 * 作用域可追加 reduced（下限），但不能用 full 解除全局/系统 reduce。
 * preference 仅供独立样板显式演示，不写回本机偏好。
 */
export function MotionPolicyProvider({ preference, children }: { preference?: MotionPreference; children: ReactNode }) {
  const [policy, setPolicy] = useState(() => readEnvironment(preference));
  const update = useCallback(() => setPolicy(readEnvironment(preference)), [preference]);
  useEffect(() => {
    const reduced = window.matchMedia(REDUCED_QUERY);
    const forced = window.matchMedia(FORCED_COLORS_QUERY);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
    reduced.addEventListener('change', update);
    forced.addEventListener('change', update);
    update();
    return () => {
      observer.disconnect();
      reduced.removeEventListener('change', update);
      forced.removeEventListener('change', update);
    };
  }, [update]);
  const select = useCallback((next: MotionPreference) => {
    applyMotionPreference(next);
    setPolicy(readEnvironment(next));
  }, []);
  const value = useMemo(() => ({ ...policy, select }), [policy, select]);
  return <MotionPolicyContext.Provider value={value}>{children}</MotionPolicyContext.Provider>;
}

export function useMotionPolicy(): MotionPreferenceController {
  const base = useContext(MotionPolicyContext);
  const { motion } = useUiAppearance();
  return useMemo(() => applyScopedMotionPolicy(base, motion), [base, motion]);
}
