import { readMotionTiming, type MotionScope } from '../../../ui/motion';

function sheetKeyframe(frame: HTMLElement): Keyframe {
  const transform = frame.dataset.placement !== 'right-center' && window.matchMedia('(max-width: 900px)').matches
    ? 'translateY(100%)'
    : 'translate(calc(100% + 32px), 10px)';
  return { transform };
}

export function animateSheetEnter(frame: HTMLElement, scope: MotionScope, reduced: boolean): Animation | null {
  return scope.transition(frame, [sheetKeyframe(frame), { transform: 'none' }], {
    ...readMotionTiming(frame, 'page', 'enter'), slot: 'sheet', fill: 'both', reduced,
  });
}

export function animateSheetExit(frame: HTMLElement, scope: MotionScope, reduced: boolean): Animation | null {
  return scope.transition(frame, [{ transform: getComputedStyle(frame).transform }, sheetKeyframe(frame)], {
    ...readMotionTiming(frame, 'page', 'exit'), slot: 'sheet', fill: 'forwards', reduced,
  });
}
