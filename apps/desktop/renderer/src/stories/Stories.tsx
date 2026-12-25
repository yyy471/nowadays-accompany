import { StoryConfiguration } from './StorySettings';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, UiThemeScope, useMotionPolicy } from '../ui';
import { errorText } from '../lib/error-text';
import { stories, type LibraryData, type StoryDetail } from './story-api';
import { poster, type Appearance } from './playback';
import { useReading } from './useReading';
import { StoryEntrance } from './StoryImprint';
import { Library } from './Library';
import { Reader } from './Reader';
import { StoryStudio } from './StoryStudio';
import type { Book, Shelf } from './story';
import './stories.css';
import './workspace.css';
import './library.css';
import './reader.css';

const preferenceKey = 'nowadays.story.appearance';
type LocalAppearance = Pick<Appearance, 'sound' | 'motion'>;
function readPreferences(): LocalAppearance {
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null');
    return { sound: value?.sound !== false, motion: value?.motion !== false };
  } catch { return { sound: true, motion: true }; }
}

interface PerformanceProps {
  initial: StoryDetail;
  models: LibraryData['models'];
  prefs: Appearance;
  settings: (prefs: Partial<Appearance>) => void;
  back: () => void;
  newStory: boolean;
}

function Performance({ initial, models, prefs, settings, back, newStory }: PerformanceProps) {
  const [opening, setOpening] = useState(newStory);
  const begin = useCallback(() => setOpening(false), []);
  const reading = useReading(initial, back);
  function change({ books, ...value }: Partial<Shelf>) {
    if (books?.[0]) reading.change(books[0]);
    if (Object.keys(value).length) settings(value);
  }
  return <Reader shelf={{ ...prefs, books: [reading.book], draft: null }} back={reading.back}
    change={change} opening={opening} begin={begin} session={reading} models={models} />;
}

export default function Stories({ night, exit, configure }: { night: boolean; exit: () => void; configure?: () => void }) {
  const [library, setLibrary] = useState<LibraryData>();
  const [creation, create] = useState(false);
  const [current, select] = useState<{ story: StoryDetail; fresh: boolean }>();
  const [localPrefs, setLocalPrefs] = useState(readPreferences);
  const prefs: Appearance = { ...localPrefs, night };
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const reduced = useMotionPolicy().reduced || !prefs.motion;
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    const result = await stories.list();
    if (request === generation.current) { setLibrary(result); report(''); }
  }, []);
  const refresh = useCallback(() => { void load().catch(error => report(errorText(error))); }, [load]);
  useEffect(() => { refresh(); return () => { generation.current++; }; }, [refresh]);
  useEffect(() => {
    if (current || creation || !library?.books.some(b => b.painting)) return;
    const timer = window.setTimeout(refresh, 1900);
    return () => window.clearTimeout(timer);
  }, [library, creation, current, refresh]);
  const card = (id: string) => library!.books.find(b => b.id === id)!;
  function settings({ sound = localPrefs.sound, motion = localPrefs.motion }: Partial<Appearance>) {
    const value = { sound, motion };
    setLocalPrefs(value);
    try { localStorage.setItem(preferenceKey, JSON.stringify(value)); } catch { /* 本次偏好继续生效。 */ }
  }
  async function open(book: Book, options?: { novel?: boolean }) {
    if (busy) return;
    wait(true);
    try {
      const story = await stories.open(book.id);
      const next = options?.novel && !story.progress.novel
        ? { ...story, progress: { ...story.progress, novel: true } }
        : story;
      if (options?.novel && !story.progress.novel) {
        void stories.progress(story.id, story.revision, next.progress).catch(() => {});
      }
      select({ story: next, fresh: false });
      report('');
    } catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  const paintingIds = new Set(library?.books.filter(b => b.painting).map(b => b.id) ?? []);
  function home() {
    create(false);
    select(undefined);
    setLibrary(undefined);
    refresh();
  }
  return <StoryConfiguration.Provider value={configure}><UiThemeScope theme="xiacheng" preset={night ? 'nightwave' : 'daylight'}
    motion={reduced ? 'reduced' : 'full'} className="story-app">
    <StoryEntrance reduced={reduced} />
    {!library ? <main className="story-stage story-wait" aria-busy={!problem}>
      <p role="status">{problem || '正在打开书架…'}</p>
      {problem && <Button onClick={refresh}>重试</Button>}
      <Button onClick={exit}>返回扩展</Button>
    </main> : current ?
      <Performance key={current.story.id} initial={current.story} newStory={current.fresh && !reduced}
        prefs={prefs} settings={settings} models={library.models} back={home} />
      : creation ? <StoryStudio library={library} back={home} start={story => select({ story, fresh: true })} />
      : <>
        <Library shelf={{ ...prefs, draft: null, hasProject: !!library.project.draft, books: library.books.map(poster) }}
          paintingIds={paintingIds}
          change={settings} onOpen={open} onOpenNovel={book => open(book, { novel: true })} create={() => create(true)} back={exit}
          manageStory={{
            async save(id, value) {
              const edit = value.title ? { kind: 'rename' as const, title: value.title } :
                { kind: 'cover' as const, asset: value.asset ?? null, motif: value.cover };
              await stories.change(id, card(id).revision, edit);
              await load();
            },
            async remove(id) {
              try { await stories.remove(id, card(id).revision); await load(); }
              catch (error) { report(errorText(error)); }
            },
            async covers(id) {
              const book = await stories.read(id);
              const seen = book.turns.find(turn => turn.id === book.progress.turnId);
              return book.artwork.filter(a => a.volume === book.volumes.length && a.kind !== 'portrait' &&
                !book.retired?.includes(a.id) && (a.sequence ?? 0) >= book.validFrom && seen &&
                ((a.sequence ?? 0) < seen.sequence || (a.turnId === seen.id && a.frame <= book.progress.frame)));
            },
          }} />
        {problem && <div className="story-warning story-toast" role="alert">{problem}
          <Button size="sm" variant="ghost" onClick={refresh}>刷新</Button>
        </div>}
      </>}
  </UiThemeScope></StoryConfiguration.Provider>;
}
