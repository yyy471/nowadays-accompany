import { WindowedList } from './WindowedList';
import { useMessageSearch } from './history-search';
import { PaperSkeleton } from '../components/PaperSkeleton';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Button, ControlButton, Icon, IconButton, SearchInput, readMotionTime, useMotionPolicy } from '../ui';
import { buildDays, calendarDays, dateLabel, dayKey, daySessions, daySnippets, dotTier, filterHistoryRows, findHits, keyToDate, rangesFor, snippet, termsFor, textFor } from './history';
import type { DaySummary, HistoryAttachmentFilter, HistoryMessageEntry, PerfRow, SnippetCard } from './history';
import { InlineDialogue, StorySpeech } from './ReplyContent';
import { isSpeakable } from './segment-voice-key';

const WEEK = '日一二三四五六';
const weekday = (key: string) => `周${WEEK[keyToDate(key).getDay()]}`;
const shortDateLabel = (key: string) => {
  const [, month, day] = key.split('-').map(Number);
  return `${month}月${day}日`;
};
const time = (timestamp: number) => new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sessionRange(startedAt: number, endedAt: number): string {
  const start = time(startedAt);
  const end = time(endedAt);
  return start === end ? start : `${start} – ${end}`;
}

function hasTextSelection(): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0);
}

function MarkedText({
  text,
  query,
  story = false,
  speech = false,
  inline = false,
}: {
  text: string;
  query: string;
  story?: boolean;
  speech?: boolean;
  inline?: boolean;
}) {
  const ranges = rangesFor(text, query);
  const renderPart = (part: string, offset = 0) => {
    if (!ranges.length) return part;
    const nodes: ReactNode[] = [];
    let from = 0;
    for (const [start, end] of ranges) {
      const left = Math.max(0, start - offset);
      const right = Math.min(part.length, end - offset);
      if (left >= right) continue;
      if (left > from) nodes.push(part.slice(from, left));
      nodes.push(<mark key={start}>{part.slice(left, right)}</mark>);
      from = right;
    }
    if (from < part.length) nodes.push(part.slice(from));
    return nodes;
  };
  if (story) return <StorySpeech text={text} renderPart={renderPart} speech={speech} />;
  return inline ? <InlineDialogue text={text} renderPart={renderPart} /> : <>{renderPart(text)}</>;
}

function HistoryDetails({ row, query = '' }: { row: PerfRow; query?: string }) {
  if (!row.attachments?.length && !row.references?.length) return null;
  return <span className="dialogue-history-details">
    {row.attachments?.map(file => <span key={file.attachmentId}>
      {file.kind === 'image' ? '图片' : '附件'} · <MarkedText text={file.fileName} query={query} />
    </span>)}
    {row.references?.map(ref => {
      const detail = [ref.fileName, ref.excerpt].filter(Boolean).join(' · ');
      return <span key={ref.referenceId}>引用{detail && <> · <MarkedText text={snippet(detail, query, 160)} query={query} /></>}</span>;
    })}
  </span>;
}

function hitJumpLabel(card: SnippetCard, query: string, roleName: string): string {
  const target = card.lines.find(line => line.main) ?? card.lines[0];
  if (!target) return '回到这句';
  return `${dateLabel(card.key)} ${time(target.createdAt)}，${target.role === 'user' ? '你' : target.otherSpeaker ?? roleName}：${snippet(textFor(target) || '还没来得及写下。', query, 90)}。回到这句`;
}

function entryJumpLabel(entry: HistoryMessageEntry, roleName: string): string {
  const firstText = entry.segments.map(textFor).filter(Boolean).join(' ') || '还没来得及写下。';
  return `${time(entry.createdAt)}，${entry.role === 'user' ? '你' : roleName}：${snippet(firstText, '', 72)}。回到这句`;
}

export function HistoryPanel({
  open,
  feedback,
  sources,
  messages: local, roleId, windowId, before, onLocateRemote,
  detachedMessages,
  roleName,
  story,
  loading: loadingPage,
  complete: pageComplete,
  error: pageError,
  onLoadEarlier,
  onLocate: locateLocal,
  onClose,
  onSpeaker,
  openerRef,
}: {
  open: boolean;
  feedback?: ReactNode;
  sources?: ReactNode;
  messages: PerfRow[];
  roleId: string;
  windowId: string;
  before?: number | null;
  onLocateRemote: (messageId: string, segmentId?: string) => void;
  detachedMessages?: ReadonlySet<string>;
  roleName: string;
  story: boolean;
  loading: boolean;
  complete: boolean;
  error: string;
  onLoadEarlier: () => void;
  onLocate: (targetId: number) => void;
  onClose: () => void;
  onSpeaker?: (row: PerfRow) => void;
  openerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const policy = useMotionPolicy();
  const [retained, setRetained] = useState(false);
  const present = open || retained;
  const [query, setQuery] = useState('');
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [attachmentFilter, setAttachmentFilter] = useState<HistoryAttachmentFilter>('all');
  const [selectedKey, setSelectedKey] = useState('');
  const [hitIndex, setHitIndex] = useState(-1);
  const [hoveredTip, setHoveredTip] = useState<{ key: string; left: number } | null>(null);
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const timelineScroll = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const streamScroll = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dayButtons = useRef(new Map<string, HTMLButtonElement>());
  const opener = useRef<HTMLElement | null>(null);
  const selectedHit = useRef<number | null>(null);
  const [byDate, setByDate] = useState(false);
  const previousTop = useRef(0);
  const atEnd = useRef(true);
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const restoreFocus = () => {
    const focused = document.activeElement;
    if (focused !== document.body && !panel.current?.contains(focused)) return;
    const target = opener.current;
    if (target?.isConnected) target.focus({ preventScroll: true });
  };

  const lookup = useMessageSearch(roleId, windowId, present ? before : null, query, 'scene', local, attachmentFilter);
  const messages = lookup.rows;
  const loading = lookup.active ? lookup.busy : loadingPage;
  const complete = lookup.active ? !lookup.more : pageComplete;
  const error = lookup.active ? (lookup.failed ? lookup.status : '') : pageError;
  const onLocate = (id: number) => {
    if (id >= 0) return locateLocal(id);
    const row = messages.find(row => row.id === id);
    if (row) onLocateRemote(row.messageId, row.segmentId);
  };
  const filteredMessages = useMemo(() => present ? filterHistoryRows(messages, attachmentFilter) : [], [present, messages, attachmentFilter]);
  const days = useMemo(() => buildDays(filteredMessages), [filteredMessages]);
  const dayMap = useMemo(() => new Map(days.map(day => [day.key, day])), [days]);
  const terms = useMemo(() => termsFor(query), [query]);
  const hits = useMemo(() => (terms.length ? findHits(filteredMessages, query) : []), [filteredMessages, query, terms]);
  const hitCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const hit of hits) {
      const key = dayKey(hit.createdAt);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [hits]);
  const latestKey = useMemo(() => days.at(-1)?.key ?? '', [days]);
  const selectedDay = dayMap.get(selectedKey);
  const dayHitCount = hitCounts.get(selectedKey) ?? 0;
  const showingHits = terms.length > 0 && dayHitCount > 0;
  const noHits = terms.length > 0 && hits.length === 0;
  const activeHitId = hitIndex >= 0 ? hits[hitIndex]?.id ?? null : null;
  const continuous = !byDate && !terms.length;
  const canJumpLatest = Boolean(latestKey && !continuous && !noHits && (!terms.length || selectedKey !== latestKey));

  const hitCards = useMemo(
    () => (selectedKey && showingHits ? daySnippets(filteredMessages, selectedKey, query) : []),
    [filteredMessages, selectedKey, query, showingHits]
  );
  const sessions = useMemo(
    () => (selectedKey && !showingHits && !noHits ? daySessions(filteredMessages, continuous ? undefined : selectedKey) : []),
    [filteredMessages, selectedKey, showingHits, noHits, continuous]
  );

  // 首帧同步打开，记录焦点和阅读位置。退出期间保留同一面板，以便随时反向。
  useLayoutEffect(() => {
    if (!open) {
      setTimelineOpen(false);
      setHoveredTip(null);
      return;
    }
    opener.current = openerRef?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setRetained(true);
    const key = selectedKey && dayMap.has(selectedKey) ? selectedKey : latestKey;
    if (key && (!selectedKey || !dayMap.has(selectedKey))) {
      setSelectedKey(key);
    }
    // 只在打开时初始化一次；之后的实时增补不重排阅读位置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useLayoutEffect(() => {
    if (open && present) search.current?.focus({ preventScroll: true });
  }, [open, present]);

  useEffect(() => {
    if (open && !selectedKey && latestKey) setSelectedKey(latestKey);
  }, [open, selectedKey, latestKey]);

  useEffect(() => {
    if (!open || loading || !query.trim() || !hits.length || hitIndex >= 0) return;
    const index = hits.length - 1;
    const hit = hits[index];
    selectedHit.current = hit.id;
    setHitIndex(index);
    setSelectedKey(dayKey(hit.createdAt));
  }, [open, loading, query, hits, hitIndex]);

  useEffect(() => {
    if (!open || !query.trim() || selectedHit.current === null) return;
    const index = hits.findIndex(hit => hit.id === selectedHit.current);
    if (index >= 0) setHitIndex(index);
  }, [open, query, hits]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented ||
          document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (timelineOpen) {
        setTimelineOpen(false);
        panel.current?.querySelector<HTMLButtonElement>('.dialogue-date-toggle')?.focus();
      } else onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose, timelineOpen]);

  useLayoutEffect(() => {
    if (open || !retained) return;
    const done = () => { setRetained(false); restoreFocus(); };
    const duration = readMotionTime(panel.current, '--nd-semantic-motion-component-exit', 160);
    if (policy.reduced || document.hidden || !duration) { done(); return; }
    const timer = window.setTimeout(done, duration);
    return () => window.clearTimeout(timer);
  }, [open, retained, policy.reduced]);

  // 时间轴支持鼠标滚轮横向平移。
  useEffect(() => {
    const scroll = timelineScroll.current;
    if (!present || !scroll) return;
    const onWheel = (event: WheelEvent) => {
      if (scroll.scrollWidth <= scroll.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      scroll.scrollLeft += event.deltaY;
      setHoveredTip(null);
    };
    scroll.addEventListener('wheel', onWheel, { passive: false });
    return () => scroll.removeEventListener('wheel', onWheel);
  }, [present, days.length, timelineOpen]);

  const syncHitForDay = (key: string) => {
    if (!terms.length) return;
    const index = hits.findIndex(hit => dayKey(hit.createdAt) === key);
    if (index >= 0) {
      selectedHit.current = hits[index].id;
      setHitIndex(index);
    }
  };

  const selectDay = (key: string) => {
    if (!dayMap.has(key)) return;
    setByDate(true);
    setSelectedKey(key);
    syncHitForDay(key);
  };

  // 命中跳转：定位到某处命中的日期与记录。
  const gotoHit = (index: number) => {
    if (!hits.length) return;
    const target = Math.max(0, Math.min(hits.length - 1, index));
    setHitIndex(target);
    const hit = hits[target];
    selectedHit.current = hit.id;
    setSelectedKey(dayKey(hit.createdAt));
  };

  const onQuery = (value: string) => {
    const nextTerms = termsFor(value);
    setByDate(false);
    setQuery(value);
    if (!nextTerms.length) {
      selectedHit.current = null;
      setHitIndex(-1);
      setSelectedKey(latestKey);
      return;
    }
    const nextHits = findHits(filterHistoryRows(local, attachmentFilter), value);
    if (!nextHits.length) {
      selectedHit.current = null;
      setHitIndex(-1);
      setSelectedKey(latestKey);
      return;
    }
    const index = nextHits.length - 1;
    const hit = nextHits[index];
    selectedHit.current = hit.id;
    setHitIndex(index);
    setSelectedKey(dayKey(hit.createdAt));
  };

  const stepDay = (delta: number, edge?: 'home' | 'end') => {
    const keys = [...dayButtons.current.keys()].filter(key => !terms.length || hitCounts.has(key));
    if (!keys.length) return;
    const at = keys.indexOf(selectedKey);
    let next = edge === 'home' ? 0 : edge === 'end' ? keys.length - 1 : at + delta;
    if (at < 0) next = delta > 0 ? 0 : keys.length - 1;
    next = Math.max(0, Math.min(keys.length - 1, next));
    const key = keys[next];
    selectDay(key);
    window.setTimeout(() => dayButtons.current.get(key)?.focus({ preventScroll: true }), 0);
  };

  const jumpLatestDay = () => {
    if (!latestKey) return;
    setByDate(false);
    setSelectedKey(latestKey);
    syncHitForDay(latestKey);
  };

  const reset = () => {
    selectedHit.current = null;
    setByDate(false);
    setQuery('');
    setAttachmentFilter('all');
    setHitIndex(-1);
    setSelectedKey(latestKey);
    search.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!open || days.length === 0) return;
    if (!dayMap.has(selectedKey)) {
      setSelectedKey(latestKey);
      selectedHit.current = null;
      setHitIndex(-1);
    }
  }, [open, attachmentFilter, days.length, dayMap, selectedKey, latestKey]);

  // 时间轴：让选中日保持可见。
  useLayoutEffect(() => {
    if (!present || !timelineOpen) return;
    const button = dayButtons.current.get(selectedKey);
    const scroll = timelineScroll.current;
    if (!button || !scroll) return;
    const box = button.getBoundingClientRect();
    const host = scroll.getBoundingClientRect();
    const target = scroll.scrollLeft + (box.left - host.left) - host.width / 2 + box.width / 2;
    scroll.scrollTo({ left: Math.max(0, target), behavior: policy.reduced ? 'auto' : 'smooth' });
  }, [selectedKey, present, timelineOpen, policy.reduced]);

  // 连续阅读从末尾开始，选定日期从当天第一条开始。补页不触发这次定位。
  useLayoutEffect(() => {
    anchor.current = null;
    const host = streamScroll.current;
    if (!open || !host) return;
    const hit = showingHits && activeHitId !== null ?
      listRef.current?.querySelector<HTMLElement>(`[data-target-id="${activeHitId}"]`) : null;
    if (hit) hit.scrollIntoView({ block: 'nearest', behavior: policy.reduced ? 'auto' : 'smooth' });
    else host.scrollTop = continuous ? host.scrollHeight : 0;
    previousTop.current = host.scrollTop;
    atEnd.current = continuous;
  }, [open, continuous, selectedKey, showingHits, activeHitId, attachmentFilter, policy.reduced]);

  useLayoutEffect(() => {
    const host = streamScroll.current;
    if (!open || !host || !continuous) return;
    const resize = new ResizeObserver(() => {
      if (atEnd.current && !anchor.current) host.scrollTop = host.scrollHeight;
      previousTop.current = host.scrollTop;
    });
    resize.observe(host);
    return () => resize.disconnect();
  }, [open, continuous]);

  function rememberReadingPosition(host: HTMLElement) {
    const top = host.getBoundingClientRect().top;
    const first = Array.from(host.querySelectorAll<HTMLElement>('[data-message-id]')).find(row => row.getBoundingClientRect().bottom > top);
    if (first?.dataset.messageId) anchor.current = { id: first.dataset.messageId, offset: first.getBoundingClientRect().top - top };
  }

  const readPrevious = () => {
    const host = streamScroll.current;
    if (!host || loading || complete || !open || anchor.current) return;
    rememberReadingPosition(host);
    if (lookup.active) lookup.load();
    else onLoadEarlier();
  };

  useLayoutEffect(() => {
    const saved = anchor.current;
    const host = streamScroll.current;
    if (!host || !saved || loading) return;
    anchor.current = null;
    const row = host.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(saved.id)}"]`);
    if (row) host.scrollTop += row.getBoundingClientRect().top - host.getBoundingClientRect().top - saved.offset;
    previousTop.current = host.scrollTop;
  }, [loading, messages, error]);

  const timelineGroups = useMemo(() => {
    if (!present || !timelineOpen || !days.length) return [];
    const first = days[0].key;
    const lastRaw = days.at(-1)!.key;
    const last = lastRaw > dayKey(Date.now()) ? lastRaw : dayKey(Date.now());
    const groups: Array<{ month: string; label: string; cells: Array<{ key: string; day: DaySummary | undefined }> }> = [];
    for (const key of calendarDays(`${first.slice(0, 8)}01`, last)) {
      const month = key.slice(0, 7);
      let group = groups.at(-1);
      if (!group || group.month !== month) {
        const date = keyToDate(key);
        const opening = date.getMonth() === 0 || groups.length === 0;
        group = { month, label: `${opening ? `${date.getFullYear()}年 ` : ''}${date.getMonth() + 1}月`, cells: [] };
        groups.push(group);
      }
      group.cells.push({ key, day: dayMap.get(key) });
    }
    return groups;
  }, [present, timelineOpen, days, dayMap]);

  const showDayTooltip = (key: string, element: HTMLButtonElement) => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    const host = timeline.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const raw = box.left - host.left + box.width / 2;
    const margin = Math.min(56, host.width / 2);
    const left = Math.max(margin, Math.min(host.width - margin, raw));
    setHoveredTip({ key, left });
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const jumps = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('.dialogue-history-jump') ?? [])];
    if (!jumps.length) return;
    const active = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    const index = active ? jumps.indexOf(active) : -1;
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) {
      dayButtons.current.get(selectedKey)?.focus({ preventScroll: true });
      return;
    }
    const next = Math.max(0, Math.min(jumps.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    jumps[next]?.focus({ preventScroll: false });
  };

  const hoveredDay = hoveredTip ? dayMap.get(hoveredTip.key) : undefined;
  const hoveredHitCount = hoveredTip ? (hitCounts.get(hoveredTip.key) ?? 0) : 0;

  if (!present) return null;
  return <section ref={panel} className="dialogue-history" data-leaving={!open ? '' : undefined}
    role="dialog" aria-modal="false" aria-labelledby="dialogue-history-title" data-open={open ? '' : undefined}
    inert={!open} aria-hidden={!open || undefined}>
    <header className="dialogue-history-head">
      <h2 id="dialogue-history-title"><Icon name="history" size={18} />历史消息</h2>
      <div className="dialogue-history-search">
        <SearchInput ref={search} id="dialogue-history-search" className="dialogue-search-field"
          label="关键词检索" placeholder="找一句话，或一个瞬间" autoComplete="off" spellCheck={false} value={query}
          onChange={event => onQuery(event.target.value)}
          clear={{ label: '清除关键词', className: 'dialogue-search-clear', onClear: () => onQuery('') }} />
        <div className="dialogue-hit-nav" hidden={!terms.length}>
          <IconButton className="dialogue-hit" variant="ghost" label="上一处" disabled={hitIndex <= 0} onClick={() => gotoHit(hitIndex - 1)} icon="chev-up" />
          <span aria-live="polite">{hits.length ? `${hitIndex + 1} / ${hits.length}` : '0 / 0'}</span>
          <IconButton className="dialogue-hit" variant="ghost" label="下一处" disabled={hitIndex < 0 || hitIndex >= hits.length - 1} onClick={() => gotoHit(hitIndex + 1)} icon="chev-down" />
        </div>
      </div>
      <IconButton className="dialogue-history-close" variant="ghost" label="关闭历史消息" onClick={onClose} icon="close" />
    </header>
    {feedback}
    {error && <div role="alert">{error} <Button size="sm" onClick={readPrevious}>重试读取</Button></div>}
    <div className="dialogue-history-filters" role="group" aria-label="按附件与交付筛选">
      {([
        ['all', '全部'],
        ['image', '图片'],
        ['document', '文档与文件'],
        ['delivery', '角色交付'],
      ] as const).map(([key, label]) => (
        <span className="dialogue-history-filter" key={key}>
          <Button size="sm" variant="ghost" aria-pressed={attachmentFilter === key} onClick={() => {
            if (attachmentFilter === key) return;
            selectedHit.current = null;
            setHitIndex(-1);
            setByDate(false);
            setAttachmentFilter(key);
          }}>
            {label}
          </Button>
        </span>
      ))}
      {days.length > 0 && <Button className="dialogue-date-toggle" size="sm" icon="calendar" variant="ghost"
        aria-expanded={timelineOpen} aria-controls="dialogue-date-picker" onClick={() => { setTimelineOpen(!timelineOpen); setHoveredTip(null); }}>
        {timelineOpen ? '收起日期' : '选择日期'}</Button>}
      <div className="dialogue-history-sources">{sources}</div>
    </div>
    {days.length > 0 && <div className="dialogue-timeline" id="dialogue-date-picker" hidden={!timelineOpen} ref={timelineRef} onMouseLeave={() => setHoveredTip(null)}>
      {hoveredTip && hoveredDay && <div className="dialogue-tl-tooltip" aria-hidden="true" style={{ left: `${hoveredTip.left}px` }}>
        <span>{shortDateLabel(hoveredTip.key)} {weekday(hoveredTip.key)}</span>
        <span className="dialogue-tl-tooltip-count">
          {terms.length && hoveredHitCount > 0 ? `命中 ${hoveredHitCount} 处` : `${hoveredDay.count} 条`}
        </span>
      </div>}
      <div className="dialogue-timeline-scroll" ref={timelineScroll} onScroll={() => setHoveredTip(null)}>
        <div className="dialogue-timeline-track" ref={track} role="toolbar" aria-orientation="horizontal" aria-label="对话日期时间轴：左右方向键切换日期，Enter 进入消息列表" data-searching={terms.length ? '' : undefined}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              stepDay(event.key === 'ArrowLeft' ? -1 : 1);
            } else if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              stepDay(0, event.key === 'Home' ? 'home' : 'end');
            } else if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === ' ') {
              if ((event.target as HTMLElement).closest('.dialogue-tl-day.has')) {
                event.preventDefault();
                listRef.current?.querySelector<HTMLElement>('.dialogue-history-jump')?.focus({ preventScroll: true });
              }
            }
          }}>
          {timelineGroups.map(group => <div key={group.month} className="dialogue-tl-month">
            <span className="dialogue-tl-month-label">{group.label}</span>
            <div className="dialogue-tl-days">
              {group.cells.map(({ key, day }) => {
                if (!day) return <span key={key} className="dialogue-tl-day" aria-hidden="true" data-week={keyToDate(key).getDay() === 1 ? '' : undefined} />;
                const on = key === selectedKey;
                const count = day.count;
                const hitCount = hitCounts.get(key) ?? 0;
                const searching = terms.length > 0;
                const dim = searching && !hitCount;
                return <button key={key} type="button" className="dialogue-tl-day has" data-week={keyToDate(key).getDay() === 1 ? '' : undefined}
                  ref={element => { if (element) dayButtons.current.set(key, element); else dayButtons.current.delete(key); }}
                  aria-pressed={on} tabIndex={on ? 0 : -1}
                  aria-label={`${dateLabel(key)} ${weekday(key)}，${count} 条消息${searching ? (hitCount ? `，命中 ${hitCount} 处` : '，没有命中') : ''}`}
                  onFocus={event => { if (event.currentTarget.matches(':focus-visible')) showDayTooltip(key, event.currentTarget); }}
                  onBlur={() => setHoveredTip(current => current?.key === key ? null : current)}
                  onMouseEnter={event => showDayTooltip(key, event.currentTarget)}
                  onMouseLeave={() => setHoveredTip(current => (current?.key === key ? null : current))}
                  onClick={() => selectDay(key)}>
                  <i className={`dialogue-tl-dot tier-${dotTier(count)}`} data-hit={hitCount > 0 && !dim ? '' : undefined} data-dim={dim ? '' : undefined} aria-hidden="true" />
                  {on ? <span className="dialogue-tl-num" aria-hidden="true">{keyToDate(key).getDate()}</span> : null}
                </button>;
              })}
            </div>
          </div>)}
        </div>
      </div>
    </div>}
    {days.length > 0 && <div className="dialogue-history-day">
      <div className="dialogue-day-title">
        <strong>{continuous ? '现场消息' : selectedDay ? `${dateLabel(selectedDay.key)} · ${weekday(selectedDay.key)}` : ''}</strong>
        <span>{showingHits
          ? `这天命中 ${dayHitCount} 处（共 ${hits.length} 处）`
          : terms.length
            ? '这天没有命中，以下为当天记录'
            : continuous ? `${days.length} 天 · ${days.reduce((count, day) => count + day.count, 0)} 条消息` : selectedDay ? `${selectedDay.count} 条消息 · ${sessions.length} 个时段` : ''}</span>
        {lookup.active && !lookup.failed && <span role="status">{lookup.status}</span>}
      </div>
      <div className="dialogue-day-tools">
        <span className="dialogue-timeline-legend" hidden={!timelineOpen} aria-hidden="true"><i className="tier-1" /><i className="tier-2" /><i className="tier-3" /><span>消息多少</span></span>
        {canJumpLatest && <button type="button" className="dialogue-latest-day" onClick={jumpLatestDay}>{terms.length ? '回到最近一天' : '回到最新'}</button>}
        {terms.length > 0 && !noHits && <button type="button" className="dialogue-clear-filters" onClick={reset}>清空条件</button>}
      </div>
    </div>}
    <div className="dialogue-history-stream" ref={streamScroll} data-empty={noHits ? '' : undefined}
      onScroll={({ currentTarget }) => {
        const top = currentTarget.scrollTop;
        if (loading && anchor.current) rememberReadingPosition(currentTarget);
        if (continuous && top < previousTop.current && top <= 80 && !error) readPrevious();
        previousTop.current = top;
        atEnd.current = currentTarget.scrollHeight - currentTarget.clientHeight - top < 24;
      }}>
      {!complete && !error && <div className="dialogue-earlier">
        <Button size="sm" variant="ghost" disabled={loading} onClick={readPrevious}>
          {loading ? '正在加载…' : lookup.active ? '更早的匹配结果' : '加载更早消息'}
        </Button>
      </div>}
      {loading && !days.length ? <PaperSkeleton label="正在读取历史…" /> : !days.length
        ? <div className="dialogue-history-empty"><Icon name="history" size={30} />
            <h3>{lookup.active && (!complete || lookup.invalid) ? lookup.status : attachmentFilter === 'image' ? '现场还没有图片' : attachmentFilter === 'document' ? '没有符合条件的文件'
              : attachmentFilter === 'delivery' ? '还没有角色交付' : '还没有可检索的历史。'}</h3>
            {attachmentFilter !== 'all' || terms.length > 0
              ? <Button size="sm" onClick={reset}>显示全部消息</Button>
              : complete && <p>发出第一条消息后，这里会按日期留下对话。</p>}</div>
        : noHits
          ? <div className="dialogue-history-empty"><Icon name="search" size={28} /><h3>{lookup.active && (loading || lookup.invalid || !complete) ? lookup.status : '没有找到匹配的消息'}</h3><p>{complete && '换一个词试试，或清空条件看看全部日期。'}</p><button type="button" className="dialogue-empty-reset" onClick={reset}>清空条件</button></div>
          : <div key={`${selectedKey}:${showingHits ? 'hits' : 'day'}`} ref={listRef} className="dialogue-history-list" onKeyDown={handleListKeyDown}>
              {showingHits
                ? <div className="dialogue-history-hits" role="list" aria-label="搜索命中列表">
                    <WindowedList items={hitCards} identity={card => card.targetId} target={activeHitId}>{card => {
                      const target = card.lines.find(line => line.main) ?? card.lines[0];
                      if (!target) return null;
                      return <article key={card.targetId} role="listitem" className="dialogue-history-hit"
                        data-active-hit={card.targetId === activeHitId ? '' : undefined}
                        data-target-id={card.targetId}
                        onClick={() => { if (!hasTextSelection()) onLocate(card.targetId); }}>
                        <div className="dialogue-history-hit-meta">
                          <span className="dialogue-history-hit-time">
                            <time dateTime={new Date(target.createdAt).toISOString()}>{time(target.createdAt)}</time>
                            {target.status === 'interrupted' ? <span className="dialogue-snippet-state">未说完</span> : null}
                          </span>
                          <ControlButton className="dialogue-history-jump"
                            aria-label={hitJumpLabel(card, query, roleName)}
                            onClick={event => {
                              event.stopPropagation();
                              onLocate(card.targetId);
                            }}>
                            <Icon name="locate" size={14} />
                            <span>回到这句</span>
                          </ControlButton>
                        </div>
                        <div className="dialogue-history-hit-lines">
                          {card.lines.map((line, index) => <div key={line.id} className={`dialogue-snippet-line${line.main ? ' main' : ''}`}>
                            <span className="dialogue-snippet-who">{line.messageId !== card.lines[index - 1]?.messageId || line.otherSpeaker !== card.lines[index - 1]?.otherSpeaker ? (line.role === 'user' ? '你' : line.otherSpeaker ?? roleName) : null}</span>
                            <span className="dialogue-snippet-body">
                              {line.actionVisible && line.action ? <span className="dialogue-snippet-cue"><span className="sr-only">动作：</span><MarkedText text={snippet(line.action, query, line.main ? 220 : 100)} query={query} inline={line.role === 'assistant'} /></span> : null}
                              {line.text || (!line.actionVisible && !line.attachments?.length && !line.references?.length) ? <span className="dialogue-snippet-text">
                                <MarkedText text={line.text ? snippet(line.text, query, line.main ? 220 : 100) : '还没来得及写下。'} query={query} story={story && line.role === 'assistant' && !line.format} speech={line.wholeStorySpeech} inline={Boolean(line.text) && line.role === 'assistant' && !line.format} />
                              </span> : null}
                              <HistoryDetails row={line} query={query} />
                            </span>
                          </div>)}
                        </div>
                      </article>;
                    }}</WindowedList>
                  </div>
                : <div className="dialogue-history-sessions" aria-label={continuous ? '已加载的对话记录' : '当天对话记录'}>
                    <WindowedList items={sessions} identity={session => session.id}
                      blockSize={Math.max(1, Math.floor(16 * sessions.length / Math.max(1, filteredMessages.length)))}>{session => <section key={session.entries.at(-1)?.messageId} className="dialogue-history-session">
                      <div className="dialogue-history-session-head">
                        <span>{continuous && `${dateLabel(session.key)} · `}{sessionRange(session.startedAt, session.endedAt)} · {session.messageCount} 条</span>
                      </div>
                      <div className="dialogue-history-card">
                        <WindowedList items={session.entries} identity={entry => entry.messageId}>{entry => <article key={entry.messageId} className="dialogue-history-entry"
                          data-role={entry.role} data-message-id={entry.messageId}
                          onClick={() => { if (!hasTextSelection()) onLocate(entry.targetId); }}>
                          <div className="dialogue-history-who">
                            <span className="dialogue-history-speaker">{entry.role === 'user' ? '你' : roleName}</span>
                            <time dateTime={new Date(entry.createdAt).toISOString()}>{time(entry.createdAt)}</time>
                          </div>
                          <div className="dialogue-history-entry-body">
                            {detachedMessages?.has(entry.messageId) && <small>已定位原文 · 上下文尚未加载</small>}
                            {entry.segments.map((segment, index) => {
                              const isLast = index === entry.segments.length - 1;
                              const showIncomplete = isLast && entry.status === 'interrupted';
                              const showFallback = !segment.text && !segment.actionVisible && !segment.attachments?.length && !segment.references?.length;
                              return <div key={segment.id} className="dialogue-history-segment">
                                {onSpeaker && isSpeakable(segment) &&
                                  <IconButton className="dialogue-history-voice" variant="ghost" size={16} icon="speaker" label="播放这句"
                                    onClick={event => { event.stopPropagation(); onSpeaker(segment); }} />}
                                {segment.actionVisible && segment.action
                                  ? <p className="dialogue-history-cue"><span className="sr-only">动作：</span>{entry.role === 'assistant' ? <InlineDialogue text={segment.action} /> : segment.action}</p>
                                  : null}
                                {(segment.text || showFallback)
                                  ? <p className="dialogue-history-text">
                                      {segment.otherSpeaker && <strong>{segment.otherSpeaker}：</strong>}
                                      {segment.text
                                        ? (entry.role === 'assistant' && !segment.format
                                          ? (story
                                            ? <StorySpeech text={segment.text} speech={segment.wholeStorySpeech} />
                                            : <InlineDialogue text={segment.text} />)
                                          : segment.text)
                                        : '还没来得及写下。'}
                                      {showIncomplete ? <span className="dialogue-history-state">未说完</span> : null}
                                    </p>
                                  : (showIncomplete ? <span className="dialogue-history-state">未说完</span> : null)}
                                <HistoryDetails row={segment} />
                              </div>;
                            })}
                          </div>
                          <ControlButton className="dialogue-history-jump"
                            aria-label={entryJumpLabel(entry, roleName)}
                            onClick={event => {
                              event.stopPropagation();
                              onLocate(entry.targetId);
                            }}>
                            <Icon name="locate" size={14} />
                          </ControlButton>
                        </article>}</WindowedList>
                      </div>
                    </section>}</WindowedList>
                  </div>}
            </div>}
    </div>
  </section>;
}
