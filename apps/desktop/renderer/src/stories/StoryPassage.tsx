import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { storyPageSize } from '../../../../backend/src/domain/story';
import { Button } from '../ui';
import { errorText } from '../lib/error-text';
import { useArchive } from './readingMemory';
import { Passage } from './ReaderPanel';
import { stories, type StoryTurn } from './story-api';
import type { Reading } from './useReading';

export interface PassageTarget { id: string; sequence: number; frame?: number }
type Direction = 'open' | 'earlier' | 'later';
export interface PassageRange {
  turns: StoryTurn[];
  before: number | null;
  after: number | null;
  current: boolean;
}

export function StoryPassage({ session, end, volume, target, lookup, keyword, novel = false }: {
  session: Reading; end: number; volume: number; target?: PassageTarget;
  lookup: (name: string) => void; keyword?: string; novel?: boolean;
}) {
  const { story, book } = session;
  const active = story.volumes.length === volume;
  const boundary = story.turns[0].sequence;
  const memory = useArchive();
  const [initial] = useState(() => novel ? undefined : memory.history);
  const [range, setRange] = useState<PassageRange | null>(() => (novel ? memory.novel : initial?.range) ??
    (active && (!target || target.sequence >= boundary)
      ? { turns: [], before: story.nextBefore, after: null, current: true } : null));
  const [loading, setLoading] = useState<Direction | null>(null);
  const [failure, setFailure] = useState<{ direction: Direction; message: string }>();
  const request = useRef<AbortController | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ line: HTMLElement; bottom: number } | null>(null);
  const placed = useRef(false);

  async function load(direction: Direction) {
    if (request.current) return;
    const before = direction === 'earlier' ? range?.before : undefined;
    const after = direction === 'later' ? range?.after : direction === 'open' && target ? target.sequence - 1 : undefined;
    if (before === null || after === null) return;
    // 只取目标与本地首轮之间缺少的正文。相邻时直接接上已读部分，不再重复请求末页。
    const gap = active && after !== undefined ? boundary - after - 1 : undefined;
    if (range && gap === 0) {
      setFailure(undefined);
      setRange({ ...range, current: true, after: null });
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setLoading(direction);
    setFailure(undefined);
    try {
      // 脉络定位直接从目标轮开始，无需读完它与最新一页之间的所有正文。
      const page = await stories.history(story.id, volume, {
        revision: story.revision, before, after, limit: gap === undefined ? undefined : Math.min(gap, storyPageSize),
      }, controller.signal);
      if (controller.signal.aborted) return;
      const first = page.items[0], last = page.items.at(-1);
      if (!first || !last || (direction === 'open' && target && first.id !== target.id) ||
          (before !== undefined && last.sequence >= before) || (after !== undefined && first.sequence <= after) ||
          (active && last.sequence >= boundary)) {
        throw new Error('原文位置已变化，请重新打开这一卷。');
      }
      const rows = page.items;
      if (direction === 'earlier') {
        const line = root.current?.querySelector<HTMLElement>('p[data-turn]');
        // 首段有分隔线和额外上边距。补页后首段样式转移，用段尾定位才能保持文字不动。
        if (line) anchor.current = { line, bottom: line.getBoundingClientRect().bottom };
      }
      if (range && direction === 'earlier') {
        setRange({ ...range, turns: [...rows, ...range.turns], before: page.nextBefore });
      } else if (range && direction === 'later') {
        setRange({ ...range, turns: [...range.turns, ...rows], after: page.nextAfter });
      } else {
        setRange({ turns: rows, before: page.nextBefore, after: page.nextAfter, current: false });
      }
    } catch (error) {
      if (!controller.signal.aborted) setFailure({ direction, message: errorText(error) });
    } finally {
      if (request.current === controller) { request.current = null; setLoading(null); }
    }
  }

  useEffect(() => {
    if (!range) void load('open');
    return () => { request.current?.abort(); request.current = null; };
  }, []);

  useLayoutEffect(() => {
    const node = root.current;
    const host = node?.closest<HTMLElement>('.story-novel, .story-history');
    if (!node || !host || !range) return;
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.line.isConnected) host.scrollTop += saved.line.getBoundingClientRect().bottom - saved.bottom;
    if (novel) memory.novel = range;
    if (!placed.current && !novel) {
      const lines = target && node.querySelectorAll<HTMLElement>(`[data-turn="${CSS.escape(target.id)}"]`);
      const line = lines?.[target?.frame ?? 0];
      if (initial) host.scrollTop = initial.top;
      else if (line) (line.querySelector('mark') ?? line).scrollIntoView({ block: 'center' });
      else host.scrollTop = host.scrollHeight;
    }
    if (!novel) memory.history = { range, top: host.scrollTop };
    placed.current = true;
    let previous = host.scrollTop;
    const scroll = () => {
      const top = host.scrollTop;
      if (!novel && memory.history?.range === range) memory.history.top = top;
      if (top < previous && top <= 64 && range.before && !failure && !loading) void load('earlier');
      previous = top;
    };
    host.addEventListener('scroll', scroll);
    return () => host.removeEventListener('scroll', scroll);
  }, [range, loading, failure, novel, target, initial, memory]);

  const prefix = useMemo(() => range?.turns.flatMap(turn => turn.frames.map((line, frame) =>
    ({ ...line, turnId: turn.id, frame }))) ?? [], [range?.turns]);
  const frames = useMemo(() => !range?.current ? prefix : prefix.length ? [...prefix, ...book.frames] : book.frames,
    [prefix, range?.current, book.frames]);
  const shown = range?.current ? { ...book, frames, index: prefix.length + book.index }
    : { ...book, frames, index: frames.length - 1, volume: '第 ' + volume + ' 卷', scene: story.volumes[volume - 1].title };
  const control = (direction: Direction, title: string) => {
    const retry = failure?.direction === direction;
    return <div className="story-page-control">
      {retry && <span role="alert">{failure.message}</span>}
      <Button size="sm" variant="ghost" disabled={!!loading} onClick={() => void load(direction)}>
        {retry ? '重试读取' : loading === direction ? '正在读取…' : title}
      </Button>
    </div>;
  };
  return <div className="story-paged-passage" ref={root}>
    {!range && (failure ? control('open', '读取原文') : <p role="status">正在打开原文…</p>)}
    {!!range?.before && control('earlier', '加载更早的正文')}
    {!!frames.length && <Passage highlight={keyword} book={shown} end={range?.current ? end : frames.at(-1)!.text.length} onPerson={lookup} />}
    {!!range?.after && control('later', '加载后续正文')}
  </div>;
}
