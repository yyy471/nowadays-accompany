import { useLayoutEffect, useRef, type RefObject } from 'react';
import { createMotionScope, readMotionTiming, useMotionPolicy } from '../ui';

/** 首次读到会话后只淡入正文。舞台、导航和输入框从首帧起就可以操作。 */
export function useConversationEntrance(pane: RefObject<HTMLElement | null>, firstVisit: boolean | undefined, ready: boolean) {
  const { reduced, forcedColors } = useMotionPolicy();
  const pending = useRef(firstVisit);
  useLayoutEffect(() => {
    if (!ready || !pending.current) return;
    const content = pane.current?.querySelector('.dialogue-messages-wrap');
    if (!content) return;
    pending.current = false;
    if (reduced || forcedColors || document.hidden ||
      document.documentElement.matches('[data-switching], [data-theme-transition], [data-feed-transition]')) return;
    const scope = createMotionScope();
    const fade = scope.transition(content, [{ opacity: .32 }, { opacity: 1 }], {
      slot: 'conversation-entry', ...readMotionTiming(content, 'component', 'enter'),
    });
    if (!fade) return;
    const controller = new AbortController();
    const events = { capture: true, signal: controller.signal };
    const stop = () => { controller.abort(); scope.cancelAll(); };
    document.addEventListener('pointerdown', stop, events);
    document.addEventListener('keydown', stop, events);
    document.addEventListener('visibilitychange', stop, events);
    void fade.finished.then(stop, stop);
    return stop;
  }, [pane, ready, reduced, forcedColors]);
}
