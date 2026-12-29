import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { storyExcerpt, storyPageSize } from '../../../../backend/src/domain/story';
import { Button, ControlButton, SearchInput, Select } from '../ui';
import { errorText } from '../lib/error-text';
import { markedText } from './ReaderPanel';
import { useArchive, useArchiveValue, type Location } from './readingMemory';
import { stories, type StoryHit } from './story-api';
import { StoryPassage } from './StoryPassage';
import type { Reading } from './useReading';

interface Props {
  session: Reading;
  at: Location | undefined;
  end: number;
  locate: (next?: Location) => void;
  lookup: (name: string) => void;
  searching: boolean;
  search: (open: boolean) => void;
}

export function StoryHistory(props: Props) {
  const { session, end, at, locate, lookup, search, searching } = props;
  const [version, reset] = useState(0);
  const number = at?.number ?? session.story.volumes.length;
  if (searching) return <HistorySearch {...props} />;
  return <div className="story-history-shell">
    <div className="story-row story-history-tools">
      <Button size="sm" variant="ghost" icon={at?.keyword !== undefined ? 'arrow-left' : 'search'}
        onClick={() => search(true)}>{at?.keyword !== undefined ? '返回搜索结果' : '搜索历史'}</Button>
      <small>第 {number} 卷{at?.turn && ' · 第 ' + at.turn.sequence + ' 轮'}</small>
      <Button size="sm" variant="ghost" onClick={() => { locate(); reset(version + 1); }}>回到当前进度</Button>
    </div>
    <div className="story-history">
      <StoryPassage key={[session.story.revision, session.story.turns[0].id, version].join('/')}
        session={session} end={end} volume={number} target={at?.turn} keyword={at?.keyword} lookup={lookup} />
    </div>
  </div>;
}

function HistorySearch({ session, end, search, locate }: Props) {
  const { story, book } = session;
  const [text, type] = useArchiveValue('keyword', '');
  const [volume, choose] = useArchiveValue('searchVolume', 0);
  const [person, select] = useArchiveValue('searchPerson', '');
  const keyword = text.trim();
  const current = story.turns.find(t => t.id === book.frames[book.index].turnId);
  const people = book.people ?? [];
  const active = !!(keyword || volume || person);
  const key = JSON.stringify([story.revision, current?.id, book.index, end, keyword, volume, person]);

  return <div className="story-history-shell">
    <div className="story-history-filters">
      <SearchInput label="搜索已读正文" placeholder="搜索已读正文或说话人" value={text} maxLength={100}
        onChange={e => type(e.target.value)} clear={{ label: '清除关键词', onClear: () => type('') }} />
      <Select aria-label="筛选卷册" value={volume} onChange={e => choose(Number(e.target.value))}>
        <option value={0}>全部卷册</option>
        {story.volumes.map(v => <option key={v.number} value={v.number}>第 {v.number} 卷 · {v.title}</option>)}
      </Select>
      <Select aria-label="筛选人物" value={person} onChange={e => select(e.target.value)}>
        <option value="">全部人物</option>
        {people.map(name => <option key={name}>{name}</option>)}
      </Select>
      <Button size="sm" variant="ghost" onClick={() => search(false)}>返回原文</Button>
    </div>
    {!active ? <p className="story-search-note">输入关键词，或选择卷册、出场人物。每轮显示首处匹配。</p>
      : !current || session.pending ? <p className="story-search-note">本轮书写结束后可检索已读正文。</p>
      : <Matches key={key} cacheKey={key} session={session} end={end} keyword={keyword}
          volume={volume} person={person} locate={locate} />}
  </div>;
}

function Matches({ cacheKey, session, end, keyword, volume, person, locate }: Pick<Props, 'session' | 'end' | 'locate'> & {
  cacheKey: string; keyword: string; volume: number; person: string;
}) {
  const { story, book } = session;
  const memory = useArchive();
  const host = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const current = story.turns.find(t => t.id === book.frames[book.index].turnId)!;
  const [cached] = useState(() => memory.search?.key === cacheKey ? memory.search : undefined);
  const [items, list] = useState<StoryHit[]>(cached?.rows ?? []);
  const [cursor, next] = useState<number | null>(cached ? cached.cursor : current.sequence);
  const [busy, wait] = useState(!cached);
  const [problem, report] = useState('');

  // 只在当前轮已展示的分镜里找，避免搜索结果、摘要或高亮透露未读下文。
  function visibleHit(): StoryHit[] {
    if ((volume && current.volume !== volume) || (person && !current.people.includes(person))) return [];
    const term = keyword.toLowerCase();
    for (let i = 0; i <= book.index; i++) {
      const line = book.frames[i];
      if (line.turnId !== current.id) continue;
      const text = i === book.index ? line.text.slice(0, end) : line.text;
      const speaker = line.speaker ?? '';
      if (text.toLowerCase().includes(term) || speaker.toLowerCase().includes(term)) {
        return [{ id: current.id, sequence: current.sequence, volume: current.volume, frame: line.frame!,
          speaker, excerpt: storyExcerpt(text, keyword) }];
      }
    }
    return [];
  }

  async function load() {
    if (request.current || cursor === null) return;
    const controller = request.current = new AbortController();
    wait(true);
    report('');
    try {
      const first = cursor === current.sequence ? visibleHit() : [];
      const page = await stories.search(story.id, {
        revision: story.revision, before: cursor, keyword, limit: storyPageSize - first.length,
        ...(volume && { volume }), ...(person && { person }),
      }, controller.signal);
      if (controller.signal.aborted) return;
      const rows = [...items, ...first, ...page.items];
      memory.search = { key: cacheKey, rows, cursor: page.nextBefore, top: host.current?.scrollTop ?? 0 };
      list(rows);
      next(page.nextBefore);
    } catch (error) {
      if (!controller.signal.aborted) report(errorText(error));
    } finally {
      if (request.current === controller) { request.current = null; wait(false); }
    }
  }
  useEffect(() => {
    const timer = cached ? undefined : window.setTimeout(load, 240);
    return () => { window.clearTimeout(timer); request.current?.abort(); request.current = null; };
  }, []);
  useLayoutEffect(() => {
    if (cached && host.current) host.current.scrollTop = cached.top;
  }, [cached]);
  return <div className="story-history-results" ref={host} onScroll={e => {
    if (memory.search?.key === cacheKey) memory.search.top = e.currentTarget.scrollTop;
  }}>
    {items.map(hit => <ControlButton className="story-hit" key={hit.id} onClick={() =>
      locate({ number: hit.volume, turn: { id: hit.id, sequence: hit.sequence, frame: hit.frame }, keyword })}>
      <small>第 {hit.volume} 卷 · 第 {hit.sequence} 轮{hit.speaker && <>　{markedText(hit.speaker, keyword)}</>}</small>
      <span>{markedText(hit.excerpt, keyword)}</span>
    </ControlButton>)}
    {problem && <p role="alert">{problem}</p>}
    {!items.length && !busy && !problem && <p className="story-search-note" role="status">已读内容中没有符合条件的正文。</p>}
    {cursor !== null && <div className="story-page-control"><Button size="sm" variant="ghost" busy={busy} onClick={load}>
      {busy ? '正在检索…' : problem ? '重试检索' : '加载更多结果'}
    </Button></div>}
  </div>;
}
