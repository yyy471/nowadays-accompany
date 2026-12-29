import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type WheelEvent } from 'react';
import { Button, ControlButton, DropdownMenu, Field, Icon, Input, Modal, SearchInput, useConfirm } from '../ui';
import { artCover, covers, fallbackArt, localArt } from './art';
import { artPath, stories, type Artwork } from './story-api';
import type { Book, Shelf } from './story';
import { StoryBrand } from './StoryImprint';

interface LibraryProps {
  shelf: Shelf;
  paintingIds?: ReadonlySet<string>;
  change: (patch: Partial<Shelf>) => void;
  onOpen: (book: Book) => void;
  onMode?: (book: Book, novel: boolean) => void;
  create: () => void;
  back?: () => void;
  manageStory?: {
    save: (id: string, value: { title?: string; cover?: Book['motif']; asset?: string }) => Promise<void>;
    remove: (id: string) => Promise<void>;
    covers: (id: string) => Promise<Artwork[]>;
  };
}

export function Library({ shelf, paintingIds, change, onOpen, onMode, create, back, manageStory }: LibraryProps) {
  const { books } = shelf;
  const [selectedId, setSelectedId] = useState<string>();
  const index = Math.max(0, books.findIndex(b => b.id === selectedId));
  const book = books[index];
  const [position, remember] = useState<{ id: string; sequence: number; volume: number; novel: boolean }>();
  const progress = book && book.id === position?.id ? position : undefined;
  useEffect(() => {
    if (!book || book.needsRepair || !onMode) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void stories.readingPosition(book.id, controller.signal).then(value => {
        if (!controller.signal.aborted) remember({ ...value, id: book.id });
      }).catch(() => { /* 进度预览失败不阻断正常开书，打开时显示存档错误。 */ });
    }, 100);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [book?.id, book?.needsRepair, !!onMode]);
  const prevBookRef = useRef<Book | undefined>(undefined);
  const prevBook = prevBookRef.current;
  useEffect(() => {
    prevBookRef.current = book;
  }, [book?.id]);

  const select = (i: number) => setSelectedId(books[i]?.id);
  const hasDraft = !!shelf.draft || !!shelf.hasProject;
  const [gallery, setGallery] = useState<Artwork[]>([]);
  const [problem, report] = useState('');
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState<'name' | 'cover' | null>(null);
  const [name, setName] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseQuery, setBrowseQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const spineList = useRef<HTMLDivElement>(null);
  const drag = useRef<number | null>(null);
  const dragged = useRef(false);
  const wheelTime = useRef(-Infinity);
  const sound = useRef<AudioContext | null>(null);
  const confirm = useConfirm();
  const count = books.length;
  const filteredBooks = books.filter(b => {
    const q = browseQuery.trim().toLocaleLowerCase();
    return !q || b.title.toLocaleLowerCase().includes(q) || (b.genre ?? '').toLocaleLowerCase().includes(q);
  });

  function statusOf(item: Book) {
    if (item.needsRepair) return '待修复';
    if (item.finished) return '已完结';
    if (paintingIds?.has(item.id)) return '封面绘制中';
    return '连载中';
  }

  useEffect(() => () => { void sound.current?.close(); }, []);
  useEffect(() => {
    let active = true;
    report('');
    setGallery([]);
    if (manageStory && edit === 'cover' && book) {
      void manageStory.covers(book.id).then(rows => { if (active) setGallery(rows); })
        .catch(() => { if (active) report('还没有可选画面。'); });
    }
    return () => { active = false; };
  }, [edit, book?.id]);

  // 键盘或滚轮切换时，让当前书脊项留在可视范围内
  useEffect(() => {
    if (count <= 1) return;
    const node = spineList.current?.querySelector<HTMLElement>('[aria-current="true"]');
    node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [index, count]);

  function chime(frequency: number) {
    if (!shelf.sound || !window.AudioContext) return;
    const ctx = sound.current ??= new AudioContext();
    const note = ctx.createOscillator(), gain = ctx.createGain();
    note.frequency.value = frequency;
    gain.gain.setValueAtTime(0.04, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
    note.connect(gain).connect(ctx.destination);
    note.start();
    note.stop(ctx.currentTime + 0.23);
  }

  function move(delta: number) {
    if (count < 2) return;
    chime(523);
    select((index + delta + count) % count);
  }

  function manage(i: number) {
    select(i);
    if (trigger.current?.getAttribute('aria-expanded') !== 'true') trigger.current?.click();
  }

  function contextKey(event: ReactKeyboardEvent, i: number) {
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      manage(i);
    }
  }

  function wheel(event: WheelEvent) {
    const insideSpine = (event.target as Element).closest('.story-spine-list');
    if (insideSpine && insideSpine.scrollHeight > insideSpine.clientHeight + 2) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (event.ctrlKey || edit || browseOpen || !delta || performance.now() - wheelTime.current < 340 || document.querySelector('[role="menu"]')) return;
    wheelTime.current = performance.now();
    move(Math.sign(delta));
  }

  function startDrag(event: PointerEvent) {
    dragged.current = false;
    const target = event.target as Element;
    drag.current = event.button === 0 && !target.closest('[aria-haspopup],[role=menu],.story-spine-rail,.story-library-top') ? event.clientX : null;
  }

  function endDrag(event: PointerEvent) {
    if (drag.current !== null && Math.abs(event.clientX - drag.current) > 46 && count > 1) {
      dragged.current = true;
      primary.current?.focus({ preventScroll: true });
      move(Math.sign(drag.current - event.clientX));
    }
    cancelDrag();
  }

  function cancelDrag() { drag.current = null; }

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || document.querySelector('[aria-modal="true"],[role="menu"]') || event.defaultPrevented) return;
      if (event.key === 'Escape' && back) { event.preventDefault(); back(); }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        move(-1);
        if (document.activeElement?.closest('.story-count')) primary.current?.focus({ preventScroll: true });
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        move(1);
        if (document.activeElement?.closest('.story-count')) primary.current?.focus({ preventScroll: true });
      } else if (event.key === 'Enter' && document.activeElement === document.body) {
        event.preventDefault();
        primary.current?.click();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  async function update(patch: { title?: string; cover?: Book['motif']; asset?: string }) {
    if (saving) return;
    setSaving(true);
    try {
      if (manageStory) await manageStory.save(book.id, patch);
      else change({ books: books.map(b => b.id === book.id ? { ...b, ...patch } : b) });
      setEdit(null);
    } catch (error) { report(error instanceof Error ? error.message : '暂时无法保存。'); }
    finally { setSaving(false); }
  }

  async function remove() {
    if (!await confirm({ title: '删除《' + book.title + '》？', tone: 'danger', confirmLabel: '删除故事',
      description: '将直接删除这部故事的所有卷、记录和图片，无法恢复。' })) return;
    if (manageStory) await manageStory.remove(book.id);
    else change({ books: books.filter(b => b.id !== book.id) });
    setSelectedId((books[index + 1] ?? books[index - 1])?.id);
  }

  function enter() {
    chime(784);
    if (book) onOpen(book);
    else create();
  }

  return <main className="story-stage story-library" aria-label="互动故事" data-multi={count > 1 ? 'true' : undefined}
    onWheel={wheel} onPointerDown={startDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag}
    onContextMenu={e => { if (book && !(e.target as Element).closest('.story-spine-rail')) { e.preventDefault(); manage(index); } }}>
    <div className="story-library-backdrop" aria-hidden="true">
      {!book && <img className="story-art" src={covers.sky.graphic} alt="" draggable={false} />}
      {book && count > 1 && prevBook && prevBook.id !== book.id && (
        <img className="story-art story-art-under" alt="" draggable={false} src={artCover(prevBook, shelf)}
          onError={e => fallbackArt(e.currentTarget, localArt(prevBook.motif))} />
      )}
      {book && <div className="story-poster" key={book.id}>
        <img draggable={false} className="story-art" alt="" src={artCover(book, shelf)}
          onError={e => fallbackArt(e.currentTarget, localArt(book.motif))} />
      </div>}
    </div>
    <div className="story-library-scrim" aria-hidden="true" />
    <div className="story-library-frame" aria-hidden="true" />

    <header className="story-mast story-library-top">
      <StoryBrand title="互动故事" back={back} label="返回扩展" />
      <div className="story-shelf-actions">
        {count > 1 && <ControlButton className="story-shelf-ghost story-all-books" aria-label={`全部故事 (${count})`}
          title="全部故事" onClick={() => { setBrowseQuery(''); setBrowseOpen(true); }}>
          <Icon name="books" size={16} /><span>全部故事 ({count})</span>
        </ControlButton>}
        {!!count && <ControlButton className="story-shelf-ghost" onClick={create}>
          <Icon name={hasDraft ? 'edit' : 'plus'} size={16} /><span>{hasDraft ? '继续创作' : '新建故事'}</span>
        </ControlButton>}
      </div>
    </header>

    <div className="story-library-body">
      <section className={'story-feature' + (!book ? ' story-prologue' : '')} aria-label={book ? '当前故事' : '空书架'}>
        <div className="story-eyebrow">
          <span className="story-seal">{book ? `卷 ${book.volumeNumber ?? 1}` : '序'}</span>
          <span className="story-meta-line">{book ? `${book.genre || '互动故事'} · ${statusOf(book)}` : '故事书架'}</span>
          {progress && progress.volume === book.volumeNumber &&
            <span className="story-resume">第 {progress.sequence} 轮</span>}
          <span className="story-eyebrow-rule" aria-hidden="true" />
        </div>
        <div className="story-heading">
          <div key={book?.id ?? 'empty'} className="story-title-block" aria-live="polite" aria-atomic="true">
            <h1 data-size={!book || book.title.length <= 7 ? 'large' : book.title.length <= 15 ? 'medium' : 'small'}
              title={book?.title}>{book?.title ?? '还没有故事'}</h1>
          </div>
        </div>
        {book?.premise ? <p className="story-premise">{book.premise}</p>
          : !book && <p className="story-premise">创建第一部互动故事，随时从这里继续阅读。</p>}
        <div className="story-feature-actions">
          <ControlButton className="story-cta" ref={primary}
            aria-label={book ? (book.needsRepair ? '存档需要修复' : '继续阅读') + '《' + book.title + '》' : undefined}
            onKeyDown={e => { if (book) contextKey(e, index); }}
            onClick={e => { if (!e.detail || !dragged.current) enter(); }}>
            <span>{book ? book.needsRepair ? '存档需要修复' : '继续阅读' : hasDraft ? '继续创作' : '开启第一部故事'}</span>
            <Icon name="arrow-right" size={16} />
          </ControlButton>
          {book && !book.needsRepair && onMode && progress && (
            <ControlButton className="story-secondary-cta" onClick={() => { chime(784); onMode(book, !progress.novel); }}>
              <Icon name={progress.novel ? 'image' : 'book'} size={16} /><span>{progress.novel ? '剧场模式' : '小说模式'}</span>
            </ControlButton>
          )}
          {book && (
            <div className="story-management" data-ui-theme="xiacheng" data-ui-preset="nightwave">
              <DropdownMenu label="管理" triggerLayout="icon" triggerRef={trigger} triggerAriaLabel={'管理《' + book.title + '》'} items={[
                { id: 'name', icon: 'edit', label: '重命名', onSelect() { setName(book.title); setEdit('name'); } },
                { id: 'cover', icon: 'image', label: '更换封面', onSelect: () => setEdit('cover') },
                { id: 'delete', icon: 'trash', label: '删除故事', separatorBefore: true, tone: 'danger', onSelect: remove },
              ]} />
            </div>
          )}
        </div>
      </section>

      {count > 1 && (
        <aside className="story-spine-rail" aria-label="故事书架">
          <div className="story-spine-head">
            <span>故事书架</span>
            <span className="story-spine-total">{String(count).padStart(2, '0')}</span>
          </div>
          <div className="story-spine-list" ref={spineList}>
            {books.map((item, i) => {
              const active = i === index;
              return (
                <ControlButton key={item.id} className="story-spine-item"
                  aria-current={active ? 'true' : undefined}
                  onKeyDown={e => contextKey(e, i)}
                  onContextMenu={e => { e.preventDefault(); e.stopPropagation(); manage(i); }}
                  onClick={() => {
                    chime(587);
                    select(i);
                    primary.current?.focus({ preventScroll: true });
                  }}>
                  <span className="story-spine-notch" aria-hidden="true" />
                  <span className="story-spine-num">{String(i + 1).padStart(2, '0')}</span>
                  <span className="story-spine-copy">
                    <strong title={item.title}>{item.title}</strong>
                    <small>{item.genre || '互动故事'} · {statusOf(item)}</small>
                  </span>
                </ControlButton>
              );
            })}
          </div>
          <div className="story-spine-foot">
            <ControlButton className="story-spine-new" onClick={create}>
              <Icon name={hasDraft ? 'edit' : 'plus'} size={15} />
              <span>{hasDraft ? '继续创作' : '新建故事'}</span>
            </ControlButton>
          </div>
        </aside>
      )}
    </div>

    {count > 1 && (
      <div className="story-count" aria-label="当前位置">
        <ControlButton className="story-link" aria-label="上一部" title="上一部" onClick={() => move(-1)}>
          <Icon name="chev-left" size={15} />
        </ControlButton>
        <span>{String(index + 1).padStart(2, '0')}<i aria-hidden="true">/</i>{String(count).padStart(2, '0')}</span>
        <ControlButton className="story-link" aria-label="下一部" title="下一部" onClick={() => move(1)}>
          <Icon name="chev-right" size={15} />
        </ControlButton>
      </div>
    )}

    <Modal open={browseOpen} onClose={() => setBrowseOpen(false)} title="全部故事" className="story-browse-dialog"
      eyebrow={`共 ${count} 部`}>
      <div className="ui-modal-content story-stack">
        <SearchInput label="检索故事" placeholder="按片名或题材筛选" value={browseQuery}
          clear={{ label: '清除故事检索', onClear: () => setBrowseQuery('') }}
          onChange={e => setBrowseQuery(e.target.value)} />
        {filteredBooks.length ? <div className="story-browse-grid">
          {filteredBooks.map(item => {
            const active = item.id === book?.id;
            return <div className="story-browse-card" key={item.id} data-active={active || undefined}>
              <ControlButton className="story-browse-select" onClick={() => {
                setSelectedId(item.id);
                setBrowseOpen(false);
                primary.current?.focus({ preventScroll: true });
              }}>
                <img src={artCover(item, shelf)} alt="" loading="lazy"
                  onError={e => fallbackArt(e.currentTarget, localArt(item.motif))} />
                <div className="story-browse-meta">
                  <strong title={item.title}>{item.title}</strong>
                  <small>{item.genre || '互动故事'} · {statusOf(item)}{active ? ' · 当前' : ''}</small>
                </div>
              </ControlButton>
              <Button size="sm" variant={active ? 'primary' : 'default'} onClick={() => {
                setSelectedId(item.id);
                setBrowseOpen(false);
                onOpen(item);
              }}>阅读</Button>
            </div>;
          })}
        </div> : <p>没有匹配的故事。</p>}
      </div>
    </Modal>
    {book && <Modal open={!!edit} onClose={() => setEdit(null)} title={edit === 'name' ? '重命名故事' : '更换封面'}>
        <div className="ui-modal-content story-stack">
          {problem && <p role="alert">{problem}</p>}
          {edit === 'name' ? <form className="story-stack" onSubmit={e => {
            e.preventDefault();
            if (name.trim()) update({ title: name.trim() });
          }}>
            <Field label="片名"><Input maxLength={160} value={name} onChange={e => setName(e.target.value)} /></Field>
            <Button variant="primary" type="submit" busy={saving} disabled={!name.trim()}>保存</Button>
          </form> : <div className="story-tiles">
            {!book.artOnly && <ControlButton className="story-tile" onClick={() => update({ cover: undefined })}>
              <img src={shelf.photos?.[book.motif]} alt="" />原画
            </ControlButton>}
            {gallery.map((item, i) => <ControlButton key={item.id} className="story-tile" onClick={() => update({ asset: item.id })}>
              <img src={artPath(book.id, item.id)} alt="" loading="lazy" />{item.kind === 'cover' ? '卷封面' : '场景'} {i + 1}
            </ControlButton>)}
            {Object.entries(covers).map(([motif, cover]) => <ControlButton key={motif} className="story-tile"
              onClick={() => update({ cover: motif as Book['motif'] })}>
              <img src={cover.graphic} alt="" />{cover.label}
            </ControlButton>)}
          </div>}
        </div>
      </Modal>}
  </main>;
}
