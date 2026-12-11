import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { SpriteMotion } from '../types';
import { createMotionScope, readMotionTime, useMotionPolicy } from '../ui/motion';

export const spriteMotionLabels: Record<SpriteMotion, string> = {
  lean: '微微凑近', back: '向后轻缩', nod: '轻轻点头', hop: '轻快一跳', shiver: '轻颤',
};

const frames: Record<SpriteMotion, Keyframe[]> = {
  lean: [
    { transform: 'none' }, { transform: 'translateY(1%) scale(1.035)', offset: 0.35 },
    { transform: 'translateY(1%) scale(1.035)', offset: 0.65 }, { transform: 'none' },
  ],
  back: [{ transform: 'none' }, { transform: 'translateY(1%) scale(.97)', offset: 0.32 }, { transform: 'none' }],
  nod: [{ transform: 'none' }, { transform: 'translateY(1.6%) scaleY(.993)', offset: 0.42 }, { transform: 'none' }],
  hop: [
    { transform: 'none' }, { transform: 'translateY(-2.5%)', offset: 0.36 },
    { transform: 'translateY(.35%)', offset: 0.8 }, { transform: 'none' },
  ],
  shiver: [0, -.45, .45, -.38, .32, -.2, .12, 0].map(x => ({ transform: `translateX(${x}%)` })),
};

export function playSpriteMotion(scope: ReturnType<typeof createMotionScope>, image: Element, motion: SpriteMotion) {
  if (document.hidden || !Object.hasOwn(frames, motion) || !image.animate) return;
  const duration = motion === 'lean'
    ? readMotionTime(image, '--nd-semantic-motion-scene', 900)
    : readMotionTime(image, '--nd-semantic-motion-page', 360);
  if (duration <= 0) return;
  const animation = scope.run(image, frames[motion], {
    slot: 'sprite-motion', duration, easing: motion === 'shiver' ? 'linear' : 'ease-in-out',
  });
  animation.id = 'sprite-' + motion;
}

type SpriteStep = {
  host: RefObject<HTMLElement | null>;
  actor: string;
  segmentId?: string;
  sprite?: string | null;
  motion?: SpriteMotion | null;
  ready: boolean;
  live: boolean;
};

/** 只在新句就绪的那一帧消费动作。回看、恢复、遮挡、坏图和减少动效均不补播。 */
export function useSpriteMotion({ host, actor, segmentId, sprite, motion, ready, live }: SpriteStep) {
  const { reduced } = useMotionPolicy();
  const [scope] = useState(createMotionScope);
  const displayed = useRef(new Map<string, { segmentId: string; sprite: string | null }>());
  useLayoutEffect(() => {
    if (!actor || !segmentId || !ready) return;
    const previous = displayed.current.get(actor);
    displayed.current.set(actor, { segmentId, sprite: sprite ?? null });
    if (!live || reduced || !motion || !sprite || previous?.segmentId === segmentId || previous?.sprite === sprite) return;
    const image = host.current?.querySelector('img');
    if (!image) return;
    playSpriteMotion(scope, image, motion);
    const stop = () => scope.cancelAll();
    document.addEventListener('visibilitychange', stop);
    return () => {
      document.removeEventListener('visibilitychange', stop);
      stop();
    };
  }, [host, actor, segmentId, sprite, motion, ready, live, reduced, scope]);
}
