import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, ControlButton, DropdownMenu, Icon, Modal, Select, useConfirm, useMotionPolicy, type IconName, type MenuItem } from '../ui';
import { artCover, fallbackArt, imageOf, localArt } from './art';
import { anchor, volumeCaption } from './playback';
import { Archive, ReadingMemory, type ArchiveState } from './readingMemory';
import { StoryPassage } from './StoryPassage';
import { Elapsed } from './StorySettings';
import type { Reading } from './useReading';
import { artPath, type ChapterDraft, type LibraryData, type StoryDetail } from './story-api';
import { stories } from './story-api';
import { errorText } from '../lib/error-text';
import { StoryPanel } from './StoryPanel';
import { advance, nextTurn, pageEnd, takeOver, type Book, type Shelf } from './story';
import { Passage, passageParts, ReaderPanel, usePassageNames, type Panel } from './ReaderPanel';
import { PlayerFree, PlayerSegments, PlayerToggle, usePlayerComposer } from '../components/PlayerComposer';

const resourcePanels: readonly Panel[] = ['人物', '世界书', '脉络', '卷册'];
const novelPaperKey = 'nowadays.story.novelPaper';
type NovelPaper = 'xuan' | 'night';
function readNovelPaper(fallbackNight: boolean): NovelPaper {
  try {
    const saved = localStorage.getItem(novelPaperKey);
    if (saved === 'xuan' || saved === 'night') return saved;
  } catch { /* 本地存储不可用时按当前昼夜回退。 */ }
  return fallbackNight ? 'night' : 'xuan';
}
const letters = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });

/** 小说和剧场沿用同一个原文进度，按剧场实际排版测量本页末尾。 */
function usePage(book: Book) {
  const probe = useRef<HTMLDivElement>(null);
  const known = usePassageNames(book);
  const { text } = book.frames[book.index];
  const [end, setEnd] = useState(0);
  useLayoutEffect(() => {
    const node = probe.current;
    if (!node) return;
    const measure = () => {
      const limit = node.clientHeight;
      setEnd(pageEnd(text, book.offset, slice => {
        node.replaceChildren(...passageParts(slice, known).map(({ start, end, name }) => {
          if (!name) return slice.slice(start, end);
          const label = document.createElement('span');
          label.className = 'story-name';
          label.textContent = name;
          return label;
        }));
        return node.scrollHeight <= limit;
      }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    document.fonts.addEventListener('loadingdone', measure);
    return () => { observer.disconnect(); document.fonts.removeEventListener('loadingdone', measure); };
  }, [text, book.offset, known]);
  return { probe, end: Math.min(text.length, end) };
}

interface ReaderProps {
  shelf: Shelf;
  change: (patch: Partial<Shelf>) => void;
  back: () => void;
  opening: boolean;
  begin: () => void;
  session?: Reading;
  models?: LibraryData['models'];
}

function drawingHint({ options, costs, painting, imageError }: StoryDetail) {
  if (painting) return '绘影进行中';
  if (options.drawing === 'manual') return '当前为全手动绘影';
  if (options.imageLimit !== null && costs.automatic >= options.imageLimit) return '本卷自动绘影已达上限';
  if (imageError) return imageError;
  if (options.drawing === 'places') return '仅在首次抵达新地点时自动绘制';
  return '续写完成后自动安排绘影，翻页不会发起新请求';
}

function Backdrop({ src, fallback }: { src: string; fallback: string }) {
  const [shown, show] = useState(src);
  // 新图加载成功才直接换上。翻页取消的预载随节点卸载，加载失败则保留原图。
  return <>
    <img key={shown} className="story-art" src={shown} alt="" onError={e => fallbackArt(e.currentTarget, fallback)} />
    {shown !== src && <img key={src} hidden src={src} alt="" onLoad={() => show(src)} />}
  </>;
}

export function Reader({ shelf, change, back, opening, begin, session, models }: ReaderProps) {
  const [book, ...others] = shelf.books;
  const patch = (value: Partial<Book>) => change({ books: [{ ...book, ...value }, ...others] });
  const chronicle = useRef<ChapterDraft | undefined>(undefined);
  const [panel, show] = useState<Panel | null>(null);
  const [lastResource, setLastResource] = useState<Panel>('人物');
  const [auto, play] = useState(false);
  const [hidden, hide] = useState(false);
  const [writing, write] = useState(false);
  const [jumpMinutes, setAdvance] = useState(0);
  const [ideas, suggest] = useState(false);
  const [choices, setChoices] = useState<string[]>([]);
  const request = useRef<AbortController | null>(null);
  const [term, chooseTerm] = useState('');
  const confirm = useConfirm();
  const pending = session?.pending;
  const finished = session?.story.finished;
  const busy = !!pending;
  const latest = session?.story.turns.at(-1);
  const undoable = !!session && !session.story.nextAfter && !busy && !finished && !!latest && latest.sequence > 1 && latest.volume === session.story.volumes.length;
  const [asking, setAsking] = useState(false);
  const [novelPaper, setNovelPaper] = useState<NovelPaper>(() => readNovelPaper(shelf.night));
  const [zoomed, setZoomed] = useState(false);
  const [artBusy, setArtBusy] = useState(false);
  useEffect(() => () => request.current?.abort(), []);
  const input = useRef<HTMLTextAreaElement>(null);
  const player = usePlayerComposer('story:' + book.id, book.draft, draft => patch({ draft }), 32000, input);
  const novel = useRef<HTMLDivElement>(null);
  // 保存资料会改变版本。保留当前作品的筛选与选中项，仅重新核对带版本的分页数据。
  const fields = useMemo<Partial<ArchiveState>>(() => ({}), [book.id]);
  const memory = useMemo(() => new ReadingMemory(fields), [fields, session?.story.revision, session?.story.turns[0].id]);
  const [reviewing, review] = useState(false);
  const reviewPosition = useRef<{ key: string; top: number } | null>(null);
  const reduced = useMotionPolicy().reduced || !shelf.motion;
  const { probe, end } = usePage(book);
  const currentFrame = book.frames[book.index];
  const { text, speaker } = currentFrame;
  const activeSceneArt = useMemo(() => {
    if (!session || book.novel || opening || !book.picture) return;
    return session.story.artwork.find(a => a.kind === 'scene' && artPath(session.story.id, a.id) === book.picture);
  }, [session, book.novel, book.picture, opening]);
  // 沿用的背景仍能放大和删除，绘制则只落在当前段，不能重画覆盖上一段。
  const ownSceneArt = activeSceneArt && activeSceneArt.turnId === currentFrame.turnId && activeSceneArt.frame === currentFrame.frame;
  function toggleNovelPaper() {
    const next: NovelPaper = novelPaper === 'xuan' ? 'night' : 'xuan';
    setNovelPaper(next);
    try { localStorage.setItem(novelPaperKey, next); } catch { /* 本地存储不可用时仅更新当前会话。 */ }
  }
  async function runArtAction(work: () => Promise<void>) {
    if (!session || artBusy) return;
    setArtBusy(true);
    try { await work(); }
    catch (error) { session.noticeText(errorText(error)); }
    finally { setArtBusy(false); }
  }
  async function deleteSceneArt() {
    if (!session || !activeSceneArt || busy || session.story.painting > 0 || artBusy) return;
    if (!await confirm({
      title: '删除这张画面？',
      description: '这张画面会从画册和使用它的段落中移除，不会影响正文。',
      tone: 'danger',
      confirmLabel: '删除画面',
    })) return;
    setZoomed(false);
    await runArtAction(() => session.edit({ kind: 'delete-artwork', asset: activeSceneArt.id }));
  }
  const page = text.slice(book.offset, end);
  // 一帧可能是整段旁白。按字素推进可见边界，未显示的文字仍参与排版。
  const starts = useMemo(() => Array.from(letters.segment(page), p => p.index), [page]);
  const key = [currentFrame.turnId, book.index, book.offset].join('/');
  const [progress, reveal] = useState({ key: '', count: 0 });
  const count = progress.key === key ? progress.count : 0;
  const done = reduced || book.novel || !book.reveal || count >= starts.length;
  const visibleEnd = done ? page.length : starts[count];
  const atPageEnd = book.index === book.end && end === text.length;
  const last = atPageEnd && !session?.story.nextAfter;
  const turn = session?.story.turns.find(t => t.id === currentFrame.turnId);
  const hasMore = session ? !finished : book.end < book.frames.length - 1;
  const compose = !finished && writing;
  const rest = !!session && !opening && !book.picture;
  const motif = localArt(book.motif);
  const art = opening ? artCover(book, shelf) : rest ? motif : imageOf(book, shelf);
  const complete = () => reveal({ key, count: Infinity });
  const openPanel = useCallback((value: Panel, name = '') => {
    play(false);
    chooseTerm(name);
    if (resourcePanels.includes(value)) setLastResource(value);
    show(value);
  }, []);
  const lookup = useCallback((name: string) => {
    openPanel(book.terms?.includes(name) && !book.people?.includes(name) ? '世界书' : '人物速览', name);
  }, [openPanel, book.terms, book.people]);
  async function undoTurn() {
    if (!session || !undoable) return;
    if (!await confirm({ title: '撤回最新一轮？', description: '将撤回这一轮的正文、后果和相关绘影，保留手改内容与实际消耗。', tone: 'danger', confirmLabel: '撤回本轮' })) return;
    try { await session.edit({ kind: 'undo' }); }
    catch (error) { session.noticeText(errorText(error)); }
  }
  function dismissIdeas() {
    suggest(false);
    request.current?.abort();
  }
  async function inspiration() {
    if (ideas) { dismissIdeas(); return; }
    suggest(true);
    if (!session) return;
    const controller = new AbortController();
    request.current = controller;
    setChoices([]); setAsking(true);
    try {
      const data = await stories.ideas(session.story.id, session.story.revision, controller.signal, anchor(book, end));
      if (!controller.signal.aborted) setChoices(data.ideas);
    } catch (error) {
      if (!controller.signal.aborted) { session.noticeText(errorText(error)); suggest(false); }
    } finally {
      if (request.current === controller) { setAsking(false); request.current = null; }
    }
  }
  function step() {
    if (hidden) { hide(false); return; }
    if (reviewing) { returnToProgress(); play(false); return; }
    if (!done) { complete(); return; }
    if (atPageEnd && session?.story.nextAfter) {
      // 自动播放跨页时等正文就绪再计时。读页失败后停下来，避免循环请求。
      void session.nextPage().then(ok => { if (!ok) play(false); });
    } else if (!last) {
      patch(advance(book, end));
      write(false);
      suggest(false);
    }
  }

  function returnToProgress() {
    const host = novel.current;
    if (host) host.scrollTop = host.scrollHeight;
    reviewPosition.current = null;
    review(false);
  }

  function focus(initial = '') {
    if (novel.current && reviewing) returnToProgress();
    if (finished) return;
    play(false);
    complete();
    write(true);
    suggest(false);
    if (initial) {
      if (player.enabled) {
        const lines = player.lines.filter(p => p.text);
        const text = initial.trim();
        const idea = text.startsWith('（') && text.endsWith('）') ? text.slice(1, -1) : text;
        player.edit([...lines, { id: Math.max(-1, ...lines.map(p => p.id)) + 1,
          kind: initial.length === 1 ? 'speech' : 'action', text: idea }]);
        requestAnimationFrame(() => input.current?.closest('.player-lines')?.querySelectorAll('textarea')[lines.length]?.focus());
      } else player.free(book.draft + initial);
    }
    input.current?.focus();
  }

  useLayoutEffect(() => {
    if (writing) input.current?.focus();
  }, [writing]);

  function send() {
    if (asking || session?.saving || player.over) return;
    if (player.privateOnly) {
      if (player.remember()) player.clear();
      return;
    }
    if (!book.draft.trim() || !player.remember()) return;
    player.clear();
    play(false);
    if (session) void session.turn('speak', anchor(book, end), jumpMinutes || undefined);
    else patch(takeOver(book, end));
    setAdvance(0);
    dismissIdeas();
    write(false);
    input.current?.blur();
  }

  useEffect(() => {
    if (!opening) return;
    const timer = window.setTimeout(begin, 2000);
    return () => window.clearTimeout(timer);
  }, [opening, begin]);

  useEffect(() => {
    if (opening || panel || hidden || done || !page) return;
    const timer = window.setTimeout(() => reveal({ key, count: count + 1 }), 42);
    return () => window.clearTimeout(timer);
  }, [opening, panel, hidden, done, key, page, count]);

  useEffect(() => {
    if (!auto || panel || hidden || opening || session?.saving) return;
    if (last && busy) return;
    if (last || document.hidden) { play(false); return; }
    const timer = done ? window.setTimeout(step, (1100 + 125 * page.length) / book.speed) : undefined;
    const pause = () => { if (document.hidden) play(false); };
    document.addEventListener('visibilitychange', pause);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', pause); };
  }, [auto, done, panel, hidden, opening, last, busy, page, key, book.speed, session?.saving]);

  useLayoutEffect(() => {
    const node = novel.current;
    if (!node) { review(false); return; }
    // 从服务设置返回同一段时保留回看位置。换段后继续跟随最新正文。
    if (reviewPosition.current?.key !== key) reviewPosition.current = null;
    if (reviewPosition.current) node.scrollTop = reviewPosition.current.top;
    let followed = -1;
    const follow = () => {
      if (reviewPosition.current && node.scrollTop + node.clientHeight < node.scrollHeight - 4) {
        review(true);
        return;
      }
      reviewPosition.current = null;
      review(false);
      node.scrollTop = node.scrollHeight;
      followed = node.scrollTop;
    };
    const readPosition = () => {
      // 初次排版时最后一行和字体可能晚于 scroll 事件到达。跟随产生的事件不能误判为上翻。
      if (!reviewPosition.current && node.scrollTop === followed) return;
      const away = node.scrollTop + node.clientHeight < node.scrollHeight - 4;
      reviewPosition.current = away ? { key, top: node.scrollTop } : null;
      review(away);
      if (away) play(false);
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener('scroll', readPosition);
    return () => { observer.disconnect(); node.removeEventListener('scroll', readPosition); };
  }, [key, book.novel, hidden, memory]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || panel || document.querySelector('[aria-modal="true"],[role="menu"]') || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.isComposing || (event.keyCode === 229 && event.key !== 'Process')) return;
      if (event.key === 'Escape') {
        if (hidden) hide(false);
        else if (ideas) dismissIdeas();
        else if (writing || event.target === input.current) { write(false); input.current?.blur(); }
        else if (auto) play(false);
        return;
      }
      if (opening || hidden || event.target === input.current ||
          (event.target instanceof Element && event.target.closest('.player-segments, .player-toggle'))) return;
      if (event.key === ' ' || event.key === 'Enter') {
        if (event.repeat) { event.preventDefault(); return; }
        if (event.target instanceof HTMLButtonElement) return;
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
      <Icon name={icon} size={19} />{caption && <span className="story-tool-caption" title={caption}>{caption}</span>}
    </ControlButton>;
  }

  const moreItems: MenuItem[] = [
    { id: 'gallery', icon: 'image', label: '画册', onSelect: () => openPanel('画册') },
    { id: 'settings', icon: 'settings', label: '阅读设置', onSelect: () => openPanel('阅读设置') },
    { id: 'hide', icon: 'expand', label: '隐藏界面', onSelect: () => { play(false); hide(true); } },
    ...(undoable && session ? [
      { id: 'rewrite', icon: 'refresh' as const, label: '重新生成本轮', separatorBefore: true, onSelect: async () => {
        play(false);
        if (await confirm({ title: '重新生成最新一轮？', tone: 'danger', confirmLabel: '确认重新生成',
          description: '生成成功后将替换最新一轮原文及相关剧情变化。会重新请求模型，可能产生文字和绘影费用。' })) {
          await session.turn('rewrite');
        }
      } },
      { id: 'undo', icon: 'reset' as const, label: '撤回本轮', tone: 'danger' as const, onSelect: () => { void undoTurn(); } },
    ] : []),
  ];

  return <Archive.Provider value={memory}><main className="story-stage story-reader" data-novel={book.novel && !hidden}
    data-novel-paper={book.novel ? novelPaper : undefined}
    data-hidden={hidden} data-compose={compose} data-busy={busy} data-rest={rest} aria-label={book.title}>
    <Backdrop key={[book.id, book.volumeNumber, session?.story.validFrom, session?.story.retired?.length].join('/')}
      src={art} fallback={motif} />
    <div ref={probe} className="story-body story-probe" aria-hidden="true" />
    {opening ? <ControlButton className="story-opening" onClick={begin} aria-label="进入正文">
      <strong title={book.title}>{book.title}</strong><span>{volumeCaption(book.volume, book.scene)}</span>
    </ControlButton> : <>
      <ControlButton className="story-stage-action" tabIndex={hidden ? 0 : -1} aria-label={hidden ? '显示界面' : '阅读下一页'}
        onClick={() => { play(false); step(); }} />
      {!hidden && <>
        <header className="story-tools">
          {tool('返回选书', 'arrow-left', back, volumeCaption(book.volume, book.scene))}
          <nav aria-label="阅读工具">
            {tool('资料', 'books', () => openPanel(lastResource), '资料')}
            {tool('历史', 'history', () => openPanel('历史记录'), '历史')}
            {book.novel && tool(novelPaper === 'xuan' ? '切到夜澜墨纸' : '切到暖宣纸',
              novelPaper === 'xuan' ? 'moon' : 'sun', toggleNovelPaper,
              novelPaper === 'xuan' ? '暖宣纸' : '夜澜墨纸')}
            {tool(auto ? '暂停' : '自动播放', auto ? 'stop' : 'play', () => { write(false); play(!auto); }, undefined, auto)}
            {tool(book.novel ? '切到剧场' : '切到小说', book.novel ? 'image' : 'book', () => {
              play(false); complete(); patch({ novel: !book.novel });
            })}
            <DropdownMenu label="更多" triggerLayout="icon" triggerClassName="story-link"
              triggerAriaLabel="更多阅读操作" items={moreItems} />
          </nav>
        </header>
        {session && !book.novel && (activeSceneArt || (session.story.options.painter && !finished) || session.story.painting > 0) && (
          <div className="story-picture-tools" role="group" aria-label="本幕画面操作">
            {session.story.painting > 0 && <span className="story-painting" role="status"><Icon name="palette" size={14} />绘制中</span>}
            {activeSceneArt && <ControlButton className="story-picture-action" aria-label="查看大图" title="查看大图"
              onClick={() => { play(false); setZoomed(true); }}>
              <Icon name="expand" size={14} /><span>查看大图</span>
            </ControlButton>}
            {session.story.options.painter && (ownSceneArt || !finished) && (
              <ControlButton className="story-picture-action" aria-label={ownSceneArt ? '重画' : '绘制本幕'}
                title={ownSceneArt ? '重画本幕' : rest ? '绘制本幕 · ' + drawingHint(session.story) : '绘制本幕'}
                disabled={busy || session.story.painting > 0 || artBusy}
                onClick={() => { void runArtAction(() => session.paint({ kind: 'scene' })); }}>
                <Icon name={ownSceneArt ? 'refresh' : 'image'} size={14} /><span>{ownSceneArt ? '重画' : '绘制本幕'}</span>
              </ControlButton>
            )}
            {activeSceneArt && <ControlButton className="story-picture-action story-picture-danger" aria-label="删除" title="删除本幕画面"
              disabled={busy || session.story.painting > 0 || artBusy}
              onClick={() => { void deleteSceneArt(); }}>
              <Icon name="trash" size={14} /><span>删除</span>
            </ControlButton>}
          </div>
        )}
        {book.novel && reviewing && <ControlButton className="story-return" onClick={returnToProgress}>
          <Icon name="chev-down" size={16} />正在回看 · 回到当前进度
        </ControlButton>}
        {book.novel ? <div className="story-novel" ref={novel}>
          <article className="story-novel-page">
            <ControlButton className="story-novel-ribbon" aria-label="打开故事资料" title="资料"
              onClick={() => openPanel(lastResource)}><span>资料</span></ControlButton>
            {session ? <StoryPassage key={[session.story.revision, session.story.turns[0].id].join('/')}
              session={session} end={end} lookup={lookup} volume={session.story.volumes.length} novel />
              : <Passage book={book} end={end} onPerson={lookup} />}
          </article>
        </div> : <div className="story-caption" data-speaker={!!speaker} key={key}>
          {speaker ? <div className="story-speaker">{speaker === book.person || book.people?.includes(speaker)
            ? <ControlButton className="story-name" title={speaker} onClick={() => lookup(speaker)}>{speaker}</ControlButton>
            : <span title={speaker}>{speaker}</span>}</div>
            : <div className="story-narration-mark" aria-hidden="true"><span /></div>}
          <div className="story-body">
            <Passage inline={page} visibleEnd={visibleEnd} book={book} end={end} onPerson={lookup} />
          </div>
        </div>}
        {session?.notice && <div className="story-warning story-toast" role="status">{session.notice}
          <Button size="sm" variant="ghost" onClick={() => session.noticeText('')}>知道了</Button>
        </div>}
        <div className="story-controls">
          {!compose && <div className="story-row">
            {finished ? <ControlButton className="story-link" onClick={() => openPanel('卷册')}>已完结 · 卷册</ControlButton>
              : <ControlButton className="story-link" aria-label="接管" title={book.draft ? '接着写未发送的行动' : '接管主角，也可以直接打字'}
                  onClick={() => focus()}><Icon name="pen" />{book.draft ? '继续输入' : '接管'}</ControlButton>}
            {busy && <ControlButton className="story-link" onClick={() => session?.interrupt()}>
              <Elapsed since={pending?.since} label="停止书写" />
            </ControlButton>}
            {(!last || !done) ? <ControlButton className="story-cta" onClick={() => { play(false); step(); }}>
              {auto ? '自动播放中' : !done ? '显示全文' : end < text.length ? '下一页' : '下一段'}<Icon name="arrow-right" />
            </ControlButton> : !busy && !finished && (session?.story.awaitingChoice
              ? <ControlButton className="story-cta" onClick={() => focus()}>轮到你决定<Icon name="pen" /></ControlButton>
              : hasMore ? <ControlButton className="story-cta" disabled={reviewing || asking || session?.saving} title={reviewing ? '请先回到当前进度' : undefined} onClick={() => {
                  if (session) void session.turn('continue');
                  else patch(nextTurn(book));
                }}>继续故事<Icon name="arrow-right" /></ControlButton>
              : !session && <span className="story-end">试阅已读完</span>)}
          </div>}
          {!compose && <small className="story-position">
            {turn && (session?.story.nextBefore || session?.story.nextAfter)
              ? `第 ${turn.sequence} 轮 · ${currentFrame.frame! + 1} / ${turn.frames.length} 段`
              : `第 ${book.index + 1} / ${book.end + 1} 段`}{!last && !auto && '　·　空格翻页'}
          </small>}
          <div className="story-compose" data-open={compose}>
            {ideas && session && <div className="story-ideas" aria-live="polite">
              {asking && <Elapsed label="正在想办法" />}
              {choices.map((idea, i) => <ControlButton className="story-choice" key={i}
                onClick={() => focus((book.draft ? '\n' : '') + idea)}>{idea}</ControlButton>)}
            </div>}
            {ideas && !session && <ControlButton className="story-idea-text" onClick={() =>
              focus((book.draft ? '\n' : '') + '（' + (book.goal || '停下来，仔细观察周围的动静') + '。）')}>
              {book.goal || '停下来，仔细观察周围的动静'}　↙
            </ControlButton>}
            <div className="story-entry">
              {session?.story.basedOnNovel && <div className="story-advance">
                <Select aria-label="本次行动推进时间" value={jumpMinutes} onChange={e => setAdvance(Number(e.target.value))}>
                  <option value={0}>随行动</option>
                  <option value={1}>1 分钟</option><option value={10}>10 分钟</option><option value={30}>半小时</option>
                  <option value={60}>1 小时</option><option value={240}>4 小时</option><option value={1440}>1 天</option><option value={10080}>1 周</option>
                </Select>
              </div>}
              <ControlButton className="story-link" title="行动灵感" aria-label="行动灵感" aria-expanded={ideas}
                disabled={busy} onClick={inspiration}><Icon name="bolt" /></ControlButton>
              <PlayerToggle editor={player} />
              {player.enabled ? <PlayerSegments key={player.scope} first={input} editor={player} send={send} /> :
              <PlayerFree key={player.scope} editor={player} variant="inline" maxLength={32000} rows={1} ref={input}
                aria-label="接管主角" placeholder={session?.story.awaitingChoice ? '说出你的决定，也可以追问、拒绝或另提办法…' : '说点什么，或描述你的行动…'}
                onFocus={() => { play(false); write(true); }}
                onKeyDown={e => {
                  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  e.preventDefault();
                  if (!e.repeat) send();
                }} />}
              {player.error && <span role="alert">{player.error}</span>}
              <Button size="sm" icon="send" disabled={player.over || (!book.draft.trim() && !player.privateOnly) || asking || session?.saving}
                onClick={send}>{player.privateOnly ? '仅记下' : '发送'}</Button>
            </div>
            {compose && (busy ? <Button onClick={() => session?.interrupt()}><Elapsed since={pending?.since} label="停止书写" /></Button>
              : <Button onClick={() => { write(false); dismissIdeas(); }}>收起</Button>)}
          </div>
        </div>
      </>}
      {session && activeSceneArt && <Modal open={zoomed} title="本幕画面" className="story-style-large" onClose={() => setZoomed(false)}>
        <div className="ui-modal-content"><img src={artPath(session.story.id, activeSceneArt.id)} alt="本幕画面" /></div>
      </Modal>}
      {panel && session && <StoryPanel chronicle={chronicle} panel={panel} term={term} open={openPanel} close={() => show(null)}
        session={session} complete={done} models={models ?? []} shelf={shelf} change={change} patch={patch} end={end} />}
      {panel && !session && <ReaderPanel panel={panel} shelf={shelf} change={change} patch={patch} end={end}
        open={openPanel} close={() => show(null)} />}
    </>}
  </main></Archive.Provider>;
}
