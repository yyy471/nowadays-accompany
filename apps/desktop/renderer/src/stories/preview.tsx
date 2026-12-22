import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConfirmProvider, ModalLayerProvider, MotionPolicyProvider, UiThemeScope, useMotionPolicy } from '../ui';
import { Library } from './Library';
import { Studio } from './Studio';
import { Reader } from './Reader';
import { covers, sampleShelf } from './samples';
import { visit, type Book, type Shelf } from './story';
import '../styles/legacy/base.css';
import '../styles/legacy/components.css';
import '../ui/theme.css';
import '../ui/fonts.css';
import '../ui/character-tokens.css';
import '../ui/motion-reduced.css';
import '../ui/character-theme.css';
import './stories.css';
import './library.css';
import './reader.css';

const storageKey = 'nowadays.story.preview.v1';

function restore(): Shelf {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (Array.isArray(data?.books) && data.books.every((b: Book) => b?.frames?.[b.index]?.text)) return data;
  } catch { /* 无法访问本地存储时仍可试阅。 */ }
  return sampleShelf();
}

function Preview() {
  const [shelf, setShelf] = useState(restore);
  const [screen, show] = useState<'library' | 'studio' | 'read' | 'opening'>('library');
  const [temporary, setTemporary] = useState(false);
  const reduced = useMotionPolicy().reduced || !shelf.motion;
  const change = (patch: Partial<Shelf>) => setShelf(old => ({ ...old, ...patch }));
  const home = () => show('library');

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(shelf)); setTemporary(false); }
    catch { setTemporary(true); }
  }, [shelf]);

  function open(book: Book, created = false) {
    change({ books: visit(shelf.books, book), ...(created ? { draft: null } : {}) });
    show(created && !reduced ? 'opening' : 'read');
  }

  const trial = { ...shelf, photos: { tide: covers.tide.photo, sky: covers.sky.photo } };
  return <UiThemeScope theme="xiacheng" preset={shelf.night ? 'nightwave' : 'daylight'}
    motion={reduced ? 'reduced' : 'full'} className="story-app">
    <ModalLayerProvider><ConfirmProvider>
      {screen === 'library' ? <Library shelf={trial} change={change} onOpen={open} create={() => show('studio')} />
        : screen === 'studio' ? <Studio draft={shelf.draft} save={draft => change({ draft })} back={home}
            start={book => open(book, true)} />
        : <Reader shelf={trial} change={change} back={home} opening={screen === 'opening'} begin={() => show('read')} />}
      {temporary && <span role="status" className="story-warning">本地保存不可用，关闭后将丢失试阅进度</span>}
    </ConfirmProvider></ModalLayerProvider>
  </UiThemeScope>;
}

createRoot(document.getElementById('root')!).render(<MotionPolicyProvider preference="system"><Preview /></MotionPolicyProvider>);
