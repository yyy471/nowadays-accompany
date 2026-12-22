import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Button, ControlButton, DropdownMenu, Field, Icon, Input, Modal, useConfirm } from '../ui';
import { artCover, covers, fallbackArt, localArt } from './art';
import { artPath, type Artwork } from './story-api';
import { slots, type Book, type Shelf } from './story';

function posterStyle(total: number, slot: number, current: number, book: Book): CSSProperties {
  const bounds = total === 1 ? [0, 100] : total === 2 ? [0, current ? 25 : 75, 100] : [0, 18, 82, 100];
  const left = bounds[slot], right = bounds[slot + 1], center = (left + right) / 2;
  const focus = book.artOnly || book.cover ? 50 : book.motif === 'tide' ? 68 : 74;
  const focalPoint = center === 50 ? (focus + 50) / 2 : focus;
  const shift = Math.min(left ? left - 4 : 0, Math.max(right === 100 ? 0 : right + 4 - 100, center - focalPoint));
  return {
    '--edge-a': left + '%', '--edge-b': right + '%',
    '--lean-a': left ? '3.4%' : '0%', '--lean-b': right === 100 ? '0%' : '3.4%',
    '--center': center + '%', '--focus': focus + '%', '--shift': shift + '%',
  } as CSSProperties;
}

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
  const menu = useRef<HTMLDivElement>(null);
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

  function manage(i: number, x?: number, y?: number) {
    select(i);
    if (!menu.current || !trigger.current) return;
    menu.current.style.setProperty('--menu-x', Math.min(x ?? innerWidth / 2, innerWidth - 128) + 'px');
    menu.current.style.setProperty('--menu-y', Math.min(y ?? innerHeight / 2, innerHeight - 48) + 'px');
    trigger.current.click();
  }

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
        if (book) active.current?.click(); else create();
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

  return <main className="story-stage story-library" aria-label="互动故事">
    <header className="story-mast">
      <span className="story-brand">{back && <ControlButton className="story-link" aria-label="返回扩展" title="返回扩展" onClick={back}>
        <Icon name="chev-left" /></ControlButton>}<i aria-hidden="true" />互动故事</span>
      {count > 1 && <span className="story-count" aria-live="polite">
        {String(index + 1).padStart(2, '0')}<i />{String(count).padStart(2, '0')}
      </span>}
      {!!count && <ControlButton className="story-new" onClick={create}><Icon name={hasDraft ? 'edit' : 'plus'} size={18} />
        {hasDraft ? '继续创作' : '新建故事'}
      </ControlButton>}
    </header>
    {count === 0 && <div className="story-prologue">
      <img className="story-art" src={covers.tide.graphic} alt="" />
      <div className="story-heading">
        <h1>序幕</h1>
        <ControlButton className="story-cta" onClick={create}>{hasDraft ? '继续创作' : '开启第一部故事'}<span aria-hidden="true">→</span></ControlButton>
      </div>
    </div>}
    <nav aria-label="选择故事" className="story-carousel" onWheel={e => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (e.ctrlKey || !delta || performance.now() - wheelTime.current < 340 || document.querySelector('[role="menu"]')) return;
      wheelTime.current = performance.now();
      move(Math.sign(delta));
    }} onPointerDown={e => {
      dragged.current = false;
      drag.current = e.button === 0 ? e.clientX : null;
    }} onPointerUp={e => {
      if (drag.current !== null && Math.abs(e.clientX - drag.current) > 46 && count > 1) {
        dragged.current = true;
        move(Math.sign(drag.current - e.clientX));
      }
      drag.current = null;
    }} onPointerCancel={() => { drag.current = null; }}>
      {slots(count, index).map((i, slot) => {
        const b = books[i], selected = index === i;
        return <ControlButton key={b.id} ref={selected ? active : undefined}
          className="story-poster" aria-label={(selected ? '继续阅读' : '选择') + '《' + b.title + '》'} aria-keyshortcuts="Shift+F10"
          aria-current={selected} data-motif={b.cover ?? b.motif} data-long={b.title.length > 7 || undefined}
          style={posterStyle(count, slot, index, b)}
          onContextMenu={e => { e.preventDefault(); manage(i, e.clientX, e.clientY); }}
          onKeyDown={e => {
            if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); manage(i); }
          }}
          onClick={e => {
            if (e.detail && dragged.current) return;
            if (!selected) { chime(587); select(i); return; }
            chime(784);
            onOpen(b);
          }}>
          <img className="story-art" draggable={false} src={artCover(b, shelf)} alt=""
            onError={e => fallbackArt(e.currentTarget, localArt(b.motif, b.id, b.volumeNumber))} />
          <span className="story-wash" />
          {selected ? <span className="story-heading">
            <span className="story-genre">{b.genre}</span>
            <strong>{b.title}</strong>
            <span className="story-cta">{b.needsRepair ? '存档需要修复' : '继续阅读'}<span aria-hidden="true">→</span></span>
          </span> : <span className="story-rail"><strong>{b.title}</strong>
            <span><Icon name={slot === 0 ? 'chev-left' : 'chev-right'} /></span>
          </span>}
        </ControlButton>;
      })}
    </nav>
    {book && <>
      <div ref={menu} className="story-manager">
        <DropdownMenu label="管理故事" triggerRef={trigger} triggerAriaLabel={'管理《' + book.title + '》'} items={[
          { id: 'name', icon: 'edit', label: '重命名', onSelect() { setName(book.title); setEdit('name'); } },
          { id: 'cover', icon: 'image', label: '更换封面', onSelect: () => setEdit('cover') },
          { id: 'delete', icon: 'trash', label: '删除故事', onSelect: remove },
        ]} />
      </div>
      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit === 'name' ? '重命名故事' : '更换封面'}>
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
              <img src={localArt(motif as Book['motif'], book.id, book.volumeNumber)} alt="" />{cover.label}
            </ControlButton>)}
          </div>}
        </div>
      </Modal>
    </>}
  </main>;
}
