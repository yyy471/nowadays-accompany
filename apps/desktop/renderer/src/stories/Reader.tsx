import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, ControlButton, Icon, Textarea, useMotionPolicy, type IconName } from '../ui';
import { imageOf } from './samples';
import { advance, nextTurn, pageEnd, takeOver, type Book, type Shelf } from './story';
import { Passage, ReaderPanel, type Panel } from './ReaderPanel';

const resources = [
  ['人物', 'user'], ['世界书', 'notebook'], ['脉络', 'activity'], ['卷册', 'folder'], ['画册', 'image'],
] as const;
const letters = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const sentences = new Intl.Segmenter('zh-CN', { granularity: 'sentence' });

/** 小说和剧场沿用同一个原文进度，按剧场实际排版测量本页末尾。 */
function usePage(book: Book) {
  const probe = useRef<HTMLDivElement>(null);
  const { text, speaker } = book.frames[book.index];
  const [end, setEnd] = useState(0);
  useLayoutEffect(() => {
    const node = probe.current;
    if (!node) return;
    const measure = () => {
      const limit = node.clientHeight;
      setEnd(pageEnd(text, book.offset, slice => {
        node.textContent = slice;
        return node.scrollHeight <= limit;
      }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    document.fonts.addEventListener('loadingdone', measure);
    return () => { observer.disconnect(); document.fonts.removeEventListener('loadingdone', measure); };
  }, [text, book.offset, speaker]);
  return { probe, end: Math.min(text.length, end) };
}

interface ReaderProps {
  shelf: Shelf;
  change: (patch: Partial<Shelf>) => void;
  back: () => void;
  opening: boolean;
  begin: () => void;
}

export function Reader({ shelf, change, back, opening, begin }: ReaderProps) {
  const [book, ...others] = shelf.books;
  const patch = (value: Partial<Book>) => change({ books: [{ ...book, ...value }, ...others] });
  const [panel, show] = useState<Panel | null>(null);
  const [auto, play] = useState(false);
  const [hidden, hide] = useState(false);
  const [writing, write] = useState(false);
  const [ideas, suggest] = useState(false);
  const [tools, pin] = useState(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const novel = useRef<HTMLDivElement>(null);
  const reduced = useMotionPolicy().reduced;
  const { probe, end } = usePage(book);
  const { text, speaker } = book.frames[book.index];
  const page = text.slice(book.offset, end);
  const parts = useMemo(() => Array.from((speaker ? letters : sentences).segment(page), p => p.segment), [speaker, page]);
  const key = [book.index, book.offset].join('/');
  const [progress, reveal] = useState({ key: '', count: 0 });
  const done = reduced || book.novel || !book.reveal || (progress.key === key && progress.count >= parts.length);
  const count = done ? parts.length : progress.key === key ? progress.count : 0;
  const last = book.index === book.end && end === text.length;
  const hasMore = book.end < book.frames.length - 1;
  const compose = writing || (last && done);
  const art = imageOf(book.motif, book.artOnly);
  const complete = () => reveal({ key, count: Infinity });
  function openPanel(value: Panel) { play(false); show(value); }
  function step() {
    if (hidden) { hide(false); return; }
    if (!done) { complete(); return; }
    if (!last) {
      patch(advance(book, end));
      write(false);
      suggest(false);
    }
  }

  function focus(initial = '') {
    play(false);
    complete();
    write(true);
    suggest(false);
    if (initial) patch({ draft: book.draft + initial });
    input.current?.focus();
  }

  useLayoutEffect(() => {
    if (writing) input.current?.focus();
  }, [writing]);

  function send() {
    if (!book.draft.trim()) return;
    play(false);
    patch(takeOver(book, end));
    suggest(false);
    write(false);
    input.current?.blur();
  }

  useEffect(() => {
    const timer = window.setTimeout(() => pin(false), 2400);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!opening) return;
    const timer = window.setTimeout(begin, 2000);
    return () => window.clearTimeout(timer);
  }, [opening, begin]);

  useEffect(() => {
    if (opening || panel || hidden || done || !page) return;
    const timer = window.setTimeout(() => reveal({ key, count: count + 1 }), speaker ? 42 : count ? 760 : 0);
    return () => window.clearTimeout(timer);
  }, [opening, panel, hidden, done, key, page, count, speaker]);

  useEffect(() => {
    if (!auto || panel || hidden || opening) return;
    if (last || document.hidden) { play(false); return; }
    const timer = done ? window.setTimeout(step, (1100 + 125 * page.length) / book.speed) : undefined;
    const pause = () => { if (document.hidden) play(false); };
    document.addEventListener('visibilitychange', pause);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', pause); };
  }, [auto, done, panel, hidden, opening, last, page, key, book.speed]);

  useLayoutEffect(() => {
    const node = novel.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [book.index, book.novel, book.offset, end]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || panel || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape' && !event.isComposing) {
        if (hidden) hide(false);
        else if (ideas) suggest(false);
        else if (writing || event.target === input.current) { write(false); input.current?.blur(); }
        else if (auto) play(false);
        else pin(!tools);
        return;
      }
      if (opening || hidden || event.target === input.current || event.isComposing) return;
      if ((event.key === ' ' || event.key === 'Enter') && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        play(false);
        step();
      } else if (event.key === 'Process' || (event.key.length === 1 && event.key !== ' ')) {
        const ime = event.key === 'Process';
        if (!ime) event.preventDefault();
        focus(ime ? '' : event.key);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  function tool(name: string, icon: IconName, action: () => void, caption?: string, pressed?: boolean) {
    return <ControlButton key={name} title={name} aria-label={name} aria-pressed={pressed}
      className="story-link" disabled={icon === 'play' && last} onClick={action}>
      <Icon name={icon} size={19} />{caption && <span>{caption}</span>}
    </ControlButton>;
  }

  return <main className="story-stage story-reader" data-novel={book.novel && !hidden}
    data-hidden={hidden} data-compose={compose} aria-label={book.title}>
    <img className="story-art" src={art} alt="" />
    <div ref={probe} className="story-body story-probe" data-speaker={!!speaker} aria-hidden="true" />
    {opening ? <ControlButton className="story-opening" onClick={begin} aria-label="进入正文">
      <strong>{book.title}</strong><span>{book.volume}　{book.scene}</span>
    </ControlButton> : <>
      <ControlButton className="story-stage-action" tabIndex={hidden ? 0 : -1} aria-label={hidden ? '显示界面' : '阅读下一页'}
        onClick={() => { play(false); step(); }} />
      {!hidden && <>
        <header className="story-tools" data-visible={tools || book.novel}>
          {tool('返回选书', 'chev-left', back, book.volume + ' · ' + book.scene)}
          <nav aria-label="故事资料">{resources.map(([name, icon]) => tool(name, icon, () => openPanel(name), name))}</nav>
          <nav aria-label="阅读工具">
            {tool('历史记录', 'history', () => openPanel('历史记录'))}
            {tool(auto ? '暂停' : '自动播放', auto ? 'stop' : 'play', () => { write(false); play(!auto); }, undefined, auto)}
            {tool(book.novel ? '切到剧场' : '切到小说', book.novel ? 'image' : 'notebook', () => {
              play(false); complete(); patch({ novel: !book.novel });
            })}
            {tool('隐藏界面', 'expand', () => { play(false); hide(true); })}
            {tool('阅读设置', 'settings', () => openPanel('阅读设置'))}
          </nav>
        </header>
        {book.novel ? <div className="story-novel" ref={novel}>
          <Passage book={book} end={end} onPerson={() => openPanel('人物速览')} />
        </div> : <div className="story-caption" key={key}>
          {speaker && <div className="story-speaker">{speaker === book.person
            ? <ControlButton className="story-name" onClick={() => openPanel('人物速览')}>{speaker}</ControlButton> : speaker}</div>}
          <div className="story-body">
            {speaker ? parts.slice(0, count).join('') : parts.slice(0, count).map((part, i) =>
              <span key={i} className={book.reveal && progress.count !== Infinity ? 'story-fade' : undefined}>
                <Passage inline={part} book={book} end={end} onPerson={() => openPanel('人物速览')} />
              </span>)}
            <span aria-hidden="true" className="story-unread">{parts.slice(count).join('')}</span>
          </div>
        </div>}
        <div className="story-controls">
          {!compose && <div className="story-row">
            <ControlButton className="story-link" onClick={() => focus()}><Icon name="edit" size={16} />接管</ControlButton>
            <ControlButton className="story-link" onClick={() => { play(false); step(); }}>
              {auto ? '自动播放中' : !done ? '显示全文' : end < text.length ? '下一页' : '下一段'}<Icon name="chev-down" size={16} />
            </ControlButton>
          </div>}
          <div className="story-compose" data-open={compose}>
            {ideas && <ControlButton className="story-idea-text" onClick={() =>
              focus((book.draft ? '\n' : '') + '（' + (book.goal || '停下来，仔细观察周围的动静') + '。）')}>
              {book.goal || '停下来，仔细观察周围的动静'}　↙
            </ControlButton>}
            <div className="story-entry">
              <ControlButton className="story-link" title="行动灵感" aria-label="行动灵感" aria-expanded={ideas}
                onClick={() => suggest(!ideas)}><Icon name="bolt" /></ControlButton>
              <Textarea variant="inline" rows={1} ref={input}
                aria-label="接管主角" placeholder="说点什么，或描述你的行动…" value={book.draft}
                onChange={e => patch({ draft: e.target.value })}
                onFocus={() => { play(false); write(true); }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
                }} />
              <Button size="sm" icon="send" disabled={!book.draft.trim()} onClick={send}>发送</Button>
            </div>
            {!last ? <Button onClick={() => { write(false); suggest(false); }}>收起</Button>
              : hasMore ? <Button variant="primary" onClick={() => {
                  patch(nextTurn(book)); write(false); suggest(false);
                }}>继续故事</Button>
              : <span className="story-end">试阅已读完</span>}
          </div>
        </div>
      </>}
      {panel && <ReaderPanel panel={panel} shelf={shelf} change={change} patch={patch} end={end}
        open={openPanel} close={() => show(null)} />}
    </>}
  </main>;
}
