import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const scrollers = '.dialogue-messages, .dialogue-history-stream, .dialogue-phone-log, .room-history, .dialogue-archive-stream';

function MeasuredBlock({ pinned, children }: { pinned: boolean; children: () => ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [placeholder, setPlaceholder] = useState(0);
  const height = pinned ? 0 : placeholder;
  const previous = useRef(0);

  useLayoutEffect(() => {
    const node = host.current;
    const root = node?.closest(scrollers);
    if (!node || !root) return;
    // 图片和换行可能改变旧块高度。恢复上方内容时用实测差值维持阅读位置。
    const was = previous.current;
    previous.current = height;
    if (was && !height && node.getBoundingClientRect().top < root.getBoundingClientRect().top)
      root.scrollTop += node.getBoundingClientRect().height - was;
  }, [height]);

  useLayoutEffect(() => {
    const node = host.current;
    const root = node?.closest(scrollers);
    if (!node || !root || pinned || typeof IntersectionObserver === 'undefined') return;
    const update = (near: boolean) => {
      if (near) setPlaceholder(0);
      else if (!node.contains(document.activeElement)) setPlaceholder(node.getBoundingClientRect().height);
    };
    const observer = new IntersectionObserver(([entry]) => update(entry.isIntersecting), {
      root, rootMargin: '900px 0px'
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [pinned]);

  return <div ref={host} className="dialogue-window-block" role="presentation"
    style={height ? { height } : undefined}>{height ? null : children()}</div>;
}

// 新页先按真实内容量高，离开视口后只保留高度。用重叠记录对齐分块，向前翻页不重建已读块。
export function WindowedList<T>({ items, identity, target, children, disabled, blockSize = 16 }: {
  items: readonly T[]; identity: (item: T) => string | number;
  target?: string | number | null; children: (item: T, index: number) => ReactNode; disabled?: boolean; blockSize?: number;
}) {
  const anchor = useRef<{ key: string | number; offset: number } | null>(null);
  const previous = anchor.current;
  const index = previous ? items.findIndex(item => identity(item) === previous.key) : -1;
  const offset = previous && index >= 0 ? (previous.offset + index) % blockSize : 0;
  useLayoutEffect(() => {
    anchor.current = items.length ? { key: identity(items[0]), offset } : null;
  });
  if (disabled || items.length <= 5 * blockSize) return <>{items.map(children)}</>;
  const result: ReactNode[] = [];
  for (let start = 0; start < items.length;) {
    const from = start;
    const end = Math.min(items.length, start === 0 && offset ? offset : start + blockSize);
    const first = identity(items[start]), last = identity(items[end - 1]);
    const pinned = (end === items.length && blockSize > 1) || (target != null && items.slice(from, end).some(item => identity(item) === target));
    result.push(<MeasuredBlock key={JSON.stringify([first, last])} pinned={pinned}>
      {() => items.slice(from, end).map((item, i) => children(item, from + i))}
    </MeasuredBlock>);
    start = end;
  }
  return <>{result}</>;
}
