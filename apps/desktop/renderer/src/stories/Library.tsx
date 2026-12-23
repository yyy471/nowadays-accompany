import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type WheelEvent } from 'react';
import { Button, ControlButton, DropdownMenu, Field, Icon, Input, Modal, SearchInput, useConfirm } from '../ui';
import { artCover, covers, fallbackArt, localArt } from './art';
import { artPath, type Artwork } from './story-api';
import { slots, type Book, type Shelf } from './story';
import { StoryBrand } from './StoryImprint';

interface LibraryProps {
  shelf: Shelf;
  change: (patch: Partial<Shelf>) => void;
  onOpen: (book: Book) => void;
  create: () => void;
  back?: () => void;
  manageStory?: {
    save: (id: string, value: { title?: string; cover?: Book['motif']; asset?: string }) => Promise<void>;
    remove: (id: string) => Promise<void>;
    covers: (id: string) => Promise<Artwork[]>;
  };
}

export function Library({ shelf, change, onOpen, create, back, manageStory }: LibraryProps) {
  const { books } = shelf;
  const [selectedId, setSelectedId] = useState<string>();
  const index = Math.max(0, books.findIndex(b => b.id === selectedId));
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
  const drag = useRef<number | null>(null);
  const dragged = useRef(false);
  const wheelTime = useRef(-Infinity);
  const sound = useRef<AudioContext | null>(null);
  const confirm = useConfirm();
  const book = books[index];
  const count = books.length;
  const posters = slots(count, index);
  const filteredBooks = books.filter(b => {
    const q = browseQuery.trim().toLocaleLowerCase();
    return !q || b.title.toLocaleLowerCase().includes(q) || (b.genre ?? '').toLocaleLowerCase().includes(q);
  });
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
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (event.ctrlKey || edit || !delta || performance.now() - wheelTime.current < 340 || document.querySelector('[role="menu"]')) return;
    wheelTime.current = performance.now();
    move(Math.sign(delta));
  }

  function startDrag(event: PointerEvent) {
    dragged.current = false;
    drag.current = event.button === 0 && !(event.target as Element).closest('[aria-haspopup],[role=menu]') ? event.clientX : null;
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
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const focused = document.activeElement?.closest('.story-carousel');
        move(event.key === 'ArrowLeft' ? -1 : 1);
        if (focused || document.activeElement?.closest('.story-count')) primary.current?.focus({ preventScroll: true });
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

  return <main className="story-stage story-library" aria-label="互动故事">
    <header className="story-mast">
      <StoryBrand title="互动故事" back={back} label="返回扩展" />
      {count > 1 && <div className="story-count">
        <ControlButton className="story-link" aria-label="上一部" title="上一部" onClick={() => move(-1)}><Icon name="chev-left" /></ControlButton>
        <span>{String(index + 1).padStart(2, '0')}<i aria-hidden="true">/</i>{String(count).padStart(2, '0')}</span>
        <ControlButton className="story-link" aria-label="下一部" title="下一部" onClick={() => move(1)}><Icon name="chev-right" /></ControlButton>
      </div>}
      <div className="story-shelf-actions">
        {count >= 4 && <ControlButton className="story-link story-all-books" aria-label="全部作品" title="全部作品" onClick={() => { setBrowseQuery(''); setBrowseOpen(true); }}>
          <Icon name="books" size={18} /><span>全部作品</span>
        </ControlButton>}
        {!!count && <ControlButton className="story-new" onClick={create}>
          <Icon name={hasDraft ? 'edit' : 'plus'} />{hasDraft ? '继续创作' : '新建故事'}
        </ControlButton>}
      </div>
    </header>
    <nav aria-label="选择故事" aria-roledescription="轮播" className={'story-carousel story-feature' + (!book ? ' story-prologue' : '')}
      data-size={posters.length} data-active={count === 2 ? index : undefined}
      onContextMenu={e => { if (book) { e.preventDefault(); manage(index); } }}
      onWheel={wheel} onPointerDown={startDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag}>
      {!book && <img className="story-art" src={covers.sky.graphic} alt="" draggable={false} />}
      {posters.map((i, slot) => {
        const b = books[i];
        const side = i === index ? 'center' : slot === 0 ? 'left' : 'right';
        return <div className="story-poster" key={b.id} data-side={side} data-slot={slot}
          onContextMenu={e => { e.preventDefault(); e.stopPropagation(); manage(i); }}>
          <img draggable={false} className="story-art" alt="" src={artCover(b, shelf)}
            onError={e => fallbackArt(e.currentTarget, localArt(b.motif))} />
          {i !== index && <ControlButton className="story-neighbor" title={b.title}
            aria-label={'选择《' + b.title + '》'} aria-keyshortcuts="Shift+F10" onKeyDown={e => contextKey(e, i)}
            onClick={e => {
              if (e.detail && dragged.current) return;
              chime(587);
              select(i);
              primary.current?.focus({ preventScroll: true });
            }}>
            <Icon name={side === 'left' ? 'chev-left' : 'chev-right'} />
            <strong>{b.title}</strong>
          </ControlButton>}
        </div>;
      })}
      <section className="story-heading">
        <div key={book?.id} className="story-title-block" aria-live="polite" aria-atomic="true">
          {book && <p className="story-genre" title={book.genre}>{book.genre}</p>}
          <h1 data-size={!book || book.title.length <= 7 ? 'large' : book.title.length <= 15 ? 'medium' : 'small'}
            title={book?.title}>{book?.title ?? '序幕'}</h1>
        </div>
        <div className="story-feature-actions">
          <ControlButton className="story-cta" ref={primary}
            aria-label={book ? (book.needsRepair ? '存档需要修复' : '继续阅读') + '《' + book.title + '》' : undefined}
            onKeyDown={e => { if (book) contextKey(e, index); }}
            onClick={e => { if (!e.detail || !dragged.current) enter(); }}>
            {book ? book.needsRepair ? '存档需要修复' : '继续阅读' : hasDraft ? '继续创作' : '开启第一部故事'}<Icon name="arrow-right" />
          </ControlButton>
          {book && <div className="story-management"><DropdownMenu label="管理故事" triggerLayout="icon" triggerRef={trigger} triggerAriaLabel={'管理《' + book.title + '》'} items={[
            { id: 'name', icon: 'edit', label: '重命名', onSelect() { setName(book.title); setEdit('name'); } },
            { id: 'cover', icon: 'image', label: '更换封面', onSelect: () => setEdit('cover') },
            { id: 'delete', icon: 'trash', label: '删除故事', separatorBefore: true, tone: 'danger', onSelect: remove },
          ]} /></div>}
        </div>
      </section>
    </nav>
    <Modal open={browseOpen} onClose={() => setBrowseOpen(false)} title="全部作品" className="story-browse-dialog"
      eyebrow={`共 ${count} 部`}>
      <div className="ui-modal-content story-stack">
        <SearchInput label="检索作品" placeholder="按片名或题材筛选" value={browseQuery}
          clear={{ label: '清除作品检索', onClear: () => setBrowseQuery('') }}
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
                  <small>{item.genre || '互动故事'}{active ? ' · 当前' : ''}</small>
                </div>
              </ControlButton>
              <Button size="sm" variant={active ? 'primary' : 'default'} onClick={() => {
                setSelectedId(item.id);
                setBrowseOpen(false);
                onOpen(item);
              }}>阅读</Button>
            </div>;
          })}
        </div> : <p>没有匹配的作品。</p>}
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
