import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type WheelEvent } from 'react';
import { Button, ControlButton, DropdownMenu, Field, Icon, Input, Modal, useConfirm } from '../ui';
import { artCover, covers, fallbackArt, localArt } from './art';
import { artPath, type Artwork } from './story-api';
import { slots, type Book, type Shelf } from './story';
import { StoryBrand } from './StoryImprint';

const shelfColumns = () => window.innerWidth < 860 ? 2 : window.innerWidth < 1180 ? 3 : 4;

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
  const [selectedIndex, select] = useState(0);
  const index = Math.max(0, Math.min(books.length - 1, selectedIndex));
  const hasDraft = !!shelf.draft || !!shelf.hasProject;
  const [gallery, setGallery] = useState<Artwork[]>([]);
  const [problem, report] = useState('');
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState<'name' | 'cover' | null>(null);
  const [name, setName] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const [columns, resize] = useState(shelfColumns);
  useEffect(() => {
    const measure = () => resize(shelfColumns());
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const drag = useRef<number | null>(null);
  const dragged = useRef(false);
  const wheelTime = useRef(0);
  const sound = useRef<AudioContext | null>(null);
  const confirm = useConfirm();
  const book = books[index];
  const count = books.length;
  const active = useRef<HTMLButtonElement>(null);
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
    if (event.ctrlKey || !delta || performance.now() - wheelTime.current < 340 || document.querySelector('[role="menu"]')) return;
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
      move(Math.sign(drag.current - event.clientX));
    }
    cancelDrag();
  }

  function cancelDrag() { drag.current = null; }

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"],[role="menu"]') || event.defaultPrevented) return;
      if (event.key === 'Escape' && back) { event.preventDefault(); back(); }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const focused = document.activeElement?.closest('.story-poster');
        move(event.key === 'ArrowLeft' ? -1 : 1);
        if (focused) requestAnimationFrame(() => active.current?.focus());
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
    select(Math.max(0, Math.min(index, count - 2)));
  }

  function enter() {
    chime(784);
    if (book) onOpen(book);
    else create();
  }

  return <main className="story-stage story-library" aria-label="互动故事">
    <header className="story-mast">
      <StoryBrand title="互动故事" back={back} label="返回扩展" />
      <div className="story-shelf-actions">
        <ControlButton className="story-link" aria-pressed={shelf.sound} aria-label="翻书音效"
          title={shelf.sound ? '关闭翻书音效' : '开启翻书音效'} onClick={() => change({ sound: !shelf.sound })}>
          <Icon name={shelf.sound ? 'speaker' : 'mute'} />
        </ControlButton>
        <ControlButton className="story-link" aria-pressed={shelf.night} aria-label="夜间模式"
          title={shelf.night ? '切到日间' : '切到夜间'} onClick={() => change({ night: !shelf.night })}>
          <Icon name={shelf.night ? 'sun' : 'moon'} />
        </ControlButton>
        {!!count && <ControlButton className="story-new" onClick={create}>
          <Icon name={hasDraft ? 'edit' : 'plus'} />{hasDraft ? '继续创作' : '新建故事'}
        </ControlButton>}
      </div>
    </header>
    <div className={'story-feature' + (!book ? ' story-prologue' : '')}
      onContextMenu={e => { if (book) { e.preventDefault(); manage(index); } }}
      onWheel={wheel} onPointerDown={startDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag}>
      <img className="story-print" alt="" draggable={false} key={book?.id ?? 'prologue'}
        src={book ? artCover(book, shelf) : covers.sky.graphic}
        onError={e => fallbackArt(e.currentTarget, localArt(book?.motif ?? 'sky'))} />
      <section className="story-heading">
        <div key={book?.id} className="story-title-block" aria-live="polite" aria-atomic="true">
          <h1 data-size={!book || book.title.length <= 5 ? 'large' : book.title.length <= 7 ? 'medium' : 'small'}
            title={book?.title}>{book?.title ?? '序幕'}</h1>
          {book && <p className="story-genre"><span>{book.genre}</span><i aria-hidden="true">/</i>
            {book.volumeNumber ? '第 ' + book.volumeNumber + ' 卷' : book.volume}
            {book.finished ? ' · 完结' : ''}</p>}
          {(!book || book.premise) && <p className="story-logline">{book
            ? book.premise : hasDraft ? '接着写下未完的构想。' : '下一站，去你想去的世界。'}</p>}
        </div>
        <div className="story-feature-actions">
          <ControlButton className="story-cta" ref={primary}
            aria-label={book ? (book.needsRepair ? '存档需要修复' : '继续阅读') + '《' + book.title + '》' : undefined}
            onKeyDown={e => { if (book) contextKey(e, index); }}
            onClick={e => { if (!e.detail || !dragged.current) enter(); }}>
            {book ? book.needsRepair ? '存档需要修复' : '继续阅读' : hasDraft ? '继续创作' : '开启第一部故事'}<Icon name="arrow-right" />
          </ControlButton>
          {book && <DropdownMenu label="管理故事" triggerLayout="icon" triggerRef={trigger} triggerAriaLabel={'管理《' + book.title + '》'} items={[
            { id: 'name', icon: 'edit', label: '重命名', onSelect() { setName(book.title); setEdit('name'); } },
            { id: 'cover', icon: 'image', label: '更换封面', onSelect: () => setEdit('cover') },
            { id: 'delete', icon: 'trash', label: '删除故事', onSelect: remove },
          ]} />}
        </div>
      </section>
    </div>
    {book && <nav aria-label="选择故事" className="story-carousel"
      onWheel={wheel} onPointerDown={startDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag}>
      <div className="story-row">
        <h2>我的故事</h2>
        {count > 1 && <div className="story-count">
          <ControlButton className="story-link" aria-label="上一部" title="上一部" onClick={() => move(-1)}><Icon name="chev-left" /></ControlButton>
          <span>{String(index + 1).padStart(2, '0')}<i aria-hidden="true">/</i>{String(count).padStart(2, '0')}</span>
          <ControlButton className="story-link" aria-label="下一部" title="下一部" onClick={() => move(1)}><Icon name="chev-right" /></ControlButton>
        </div>}
      </div>
      <div className="story-strip">
        {slots(count, index, columns).map(i => {
          const b = books[i], selected = index === i;
          return <ControlButton key={b.id} ref={selected ? active : undefined}
            className="story-poster" aria-label={(selected ? '继续阅读' : '选择') + '《' + b.title + '》'} aria-keyshortcuts="Shift+F10"
            aria-current={selected} title={b.title} tabIndex={selected ? 0 : -1}
            onContextMenu={e => { e.preventDefault(); manage(i); }} onKeyDown={e => contextKey(e, i)}
            onClick={e => {
              if (e.detail && dragged.current) return;
              if (!selected) { chime(587); select(i); return; }
              enter();
            }}>
            <span className="story-thumb">
              <img draggable={false} src={artCover(b, shelf)} alt="" onError={e => fallbackArt(e.currentTarget, localArt(b.motif))} />
              {selected && <span className="story-bookmark" aria-hidden="true" />}
            </span>
            <span className="story-spine"><strong>{b.title}</strong>
              <span>{b.volumeNumber ? '第 ' + b.volumeNumber + ' 卷' : b.volume}</span>
            </span>
          </ControlButton>;
        })}
      </div>
    </nav>}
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
