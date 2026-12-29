import { explicitEffort } from '../../../../backend/src/domain/reasoning';
import { modelOption } from '../../../../backend/src/domain/model-directory';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Modal, Select, Switch, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { artPath, type ChapterDraft, type LibraryData } from './story-api';
import { StorySettings, Usage } from './StorySettings';
import { allowsStyleImage } from '../../../../backend/src/domain/illustration-style';
import { referenceConsent, StoryArtStyle } from './StoryArtStyle';
import { imageOf } from './art';
import { validOptions } from './preferences';
import { People, WorldBook } from './StoryRecords';
import { Threads, Volumes } from './StoryArchives';
import { StoryEdits, useEditGate, usePendingEdit } from './StoryEdits';
import { useArchive, useArchiveValue, type Location } from './readingMemory';
import { StoryHistory } from './StoryHistory';
import type { PassageTarget } from './StoryPassage';
import type { Book, Shelf } from './story';
import type { Reading } from './useReading';
import { DrawerTabs, type Panel } from './ReaderPanel';

interface Props {
  chronicle: React.RefObject<ChapterDraft | undefined>;
  panel: Panel;
  term: string;
  session: Reading;
  models: LibraryData['models'];
  shelf: Shelf;
  change: (value: Partial<Shelf>) => void;
  patch: (value: Partial<Book>) => void;
  end: number;
  complete: boolean;
  open: (panel: Panel, name?: string) => void;
  close: () => void;
}

function Settings({ session, models, shelf, patch, change }: Props) {
  const { story, book, pending } = session;
  const [draft, update] = useState<typeof story.options>();
  const options = draft ?? story.options;
  const [data, upload] = useState('');
  const [problem, report] = useState('');
  const [savedNote, setSavedNote] = useState(false);
  // 对比每项独立选择时，旧作品的 default 与省略该字段等价。
  const comparable = ({ writeReasoningEffort, analysisReasoningEffort, directorReasoningEffort,
    visualReasoningEffort, ...rest }: typeof options) => JSON.stringify([
    rest, explicitEffort(writeReasoningEffort), explicitEffort(analysisReasoningEffort),
    explicitEffort(directorReasoningEffort),
    explicitEffort(visualReasoningEffort),
  ]);
  const changed = !!data || (!!draft && comparable(story.options) !== comparable(options));
  // 跳到模型服务会隐藏阅读器并中止续写，先让本轮书写或保存完成。
  const configureDisabledReason = pending ? '请等本轮写完，或回到正文停止书写后再管理模型服务。'
    : session.saving ? '故事保存后即可管理模型服务。' : undefined;
  usePendingEdit(changed ? { label: '故事设置', valid: !pending && validOptions(options, models), busy: session.saving, save } : null);
  function editOptions(next: typeof options) {
    setSavedNote(false);
    report('');
    if (next.painter?.endpoint !== options.painter?.endpoint || next.painter?.resourceId !== options.painter?.resourceId || next.painter?.modelName !== options.painter?.modelName) upload('');
    update(next);
  }
  function revert() {
    upload('');
    update(undefined);
    report('');
    setSavedNote(false);
  }
  async function save() {
    try {
      report('');
      await session.edit({ kind: 'settings', options, ...(data && { referenceData: data }) });
      // 成功后以服务端返回的选项为准。新字段排序、规范化和新素材 ID 都可能改变对象的序列化结果。
      update(current => current === options ? undefined : current);
      upload(current => current === data ? '' : current);
      setSavedNote(true);
      return true;
    } catch (error) { report(errorText(error)); return false; }
  }
  return <>
    <section className="story-settings-group" aria-label="阅读偏好">
      <div className="story-row"><h3>阅读偏好</h3><small>即时生效</small></div>
      <Field label="自动播放间隔" hint="只改变分镜停留时间，到本轮末尾停止。">
        <Select value={book.speed} onChange={e => patch({ speed: Number(e.target.value) })}>
          <option value="0.7">慢速</option><option value="1">标准</option><option value="1.5">快速</option>
        </Select>
      </Field>
      <Switch label="旁白和对白逐字显示" checked={book.reveal} onCheckedChange={reveal => patch({ reveal })} />
      <Switch label="界面动效" checked={shelf.motion} onCheckedChange={motion => change({ motion })} />
      <Switch label="翻书音效" checked={shelf.sound} onCheckedChange={sound => change({ sound })} />
    </section>
    <section className="story-stack story-story-settings" aria-label="本部故事设置">
      <div className="story-row"><h3>本部故事设置</h3><small>需保存后生效</small></div>
      <StoryArtStyle models={models} options={options} change={editOptions} live={{ id: story.id, data, upload: value => { setSavedNote(false); upload(value); } }} />
      <StorySettings expanded imported={!!story.basedOnNovel} models={models} options={options} change={editOptions}
        configureDisabledReason={configureDisabledReason} />
      {savedNote && !changed && <small role="status" className="story-saved-note">故事设置已保存</small>}
      {problem && <p role="alert">{problem}</p>}
      {changed && <div className="story-save-bar" role="region" aria-label="未保存的故事设置">
        <small>本部故事设置有未保存的改动</small>
        <div className="story-row">
          <Button size="sm" disabled={session.saving} onClick={revert}>还原</Button>
          <Button size="sm" disabled={!!pending || !validOptions(options, models)} busy={session.saving}
            variant="primary" onClick={save}>保存故事设置</Button>
        </div>
      </div>}
    </section>
    <Disclosure title="本部用量" description={'绘影 ' + story.costs.images + ' 次'}><Usage story={story} /></Disclosure>
    <p className="story-shortcut-line">空格翻页 · 直接打字接管 · Enter 发送 · Shift+Enter 换行 · Esc 收起</p>
  </>;
}

function Gallery({ session, shelf, open, models }: Props) {
  const confirm = useConfirm();
  const { story, book, progress } = session;
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const positions = new Map(story.turns.map(t => [t.id, t.sequence]));
  const current = positions.get(progress.turnId) ?? Infinity;
  for (const art of story.artwork) if (art.sequence !== undefined) positions.set(art.turnId, art.sequence);
  const exact = story.artwork.find(a => a.kind === 'scene' && a.turnId === progress.turnId &&
    a.frame === progress.frame && !story.retired?.includes(a.id));
  const list = story.artwork.filter(a => {
    if (a.kind === 'portrait' || a === exact || story.retired?.includes(a.id)) return false;
    const n = positions.get(a.turnId) ?? -1;
    return n < current || (n === current && a.frame <= progress.frame);
  });
  // 沿用前面的画面时，画册直接选中原图，让当前分镜保留独立的绘制入口。
  const [selection, view] = useArchiveValue('gallery', () => {
    if (book.picture) return list.find(a => a.kind === 'scene' && artPath(story.id, a.id) === book.picture)?.id ?? '';
    const recent = list.filter(a => a.kind === 'scene' && a.volume === book.volumeNumber && positions.has(a.turnId));
    recent.sort((a, b) => positions.get(b.turnId)! - positions.get(a.turnId)! || b.frame - a.frame);
    return recent[0]?.id ?? '';
  });
  const item = list.find(a => a.id === selection);
  const image = item ? artPath(story.id, item.id) : imageOf(book, shelf);
  const index = item ? list.indexOf(item) + 1 : 0;
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = strip.current;
    const tile = node?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!node || !tile) return;
    const box = node.getBoundingClientRect();
    const active = tile.getBoundingClientRect();
    if (active.left < box.left || active.right > box.right) {
      node.scrollLeft += active.left - box.left - (node.clientWidth - active.width) / 2;
    }
  }, [index, list.length]);
  function step(delta: number) {
    const next = (index + delta + list.length + 1) % (list.length + 1);
    view(list[next - 1]?.id ?? '');
  }
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if (!strip.current || strip.current.closest('[inert]') || e.altKey || e.metaKey || e.ctrlKey || e.isComposing) return;
      if (e.defaultPrevented || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault(); step(e.key === 'ArrowLeft' ? -1 : 1);
    }
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });
  async function request(work: () => Promise<void>) {
    wait(true); report('');
    try { await work(); } catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  const scene = !!item && item.kind === 'scene';
  const candidate = item ?? exact;
  const painter = story.options.painter;
  const [selected, mark] = useState('');
  const canSetCover = !!candidate && candidate.volume === story.volumes.length && story.volumes.at(-1)?.cover !== candidate.id;
  const canSetRef = !!candidate && !!painter && allowsStyleImage(modelOption(models, 'image', painter));
  const empty = !exact && list.length === 0;
  const canPaintCover = !item && !exact && !!painter && !story.volumes.at(-1)?.cover;
  return <>
    {empty ? <section className="story-gallery-empty">
      <small>第 {story.volumes.length} 卷</small>
      <h3>{story.painting ? '正在绘制画面' : '还没有收录画面'}</h3>
      <p>{story.painting ? '离开画册后仍会继续绘制。' : painter
        ? '可以从当前分镜开始，插画会按故事进度收录。' : '选择绘影服务后，就可以为故事绘制插画。'}</p>
    </section> : <>
      <ControlButton className="story-picture-trigger" aria-label={item ? '放大故事插画' : '放大本幕画面'} onClick={() => setZoomed(true)}>
        <img className="story-picture" src={image} alt={item ? '故事插画' : '本幕画面'} />
      </ControlButton>
      <Modal open={zoomed} title={item ? '故事插画' : '本幕画面'} className="story-style-large" onClose={() => setZoomed(false)}>
        <div className="ui-modal-content"><img src={image} alt={item ? '故事插画' : '本幕画面'} /></div>
      </Modal>
      {list.length > 0 && <div className="story-film story-strip" ref={strip}>
        <ControlButton className="story-tile" aria-pressed={!item} onClick={() => view('')}>
          <img src={imageOf(book, shelf)} alt="" />当前分镜
        </ControlButton>
        {list.map(a => <ControlButton key={a.id} className="story-tile" aria-pressed={a.id === item?.id} onClick={() => view(a.id)}>
          <img src={artPath(story.id, a.id)} loading="lazy" alt="" />
          卷 {a.volume} · {a.kind === 'cover' ? '封面' : '场景'}
        </ControlButton>)}
      </div>}
    </>}
    <div className={'story-gallery-footer' + (empty ? ' is-empty' : '')}>
      {list.length > 0 && <div className="story-gallery-nav">
        <Button size="sm" icon="chev-left" onClick={() => step(-1)}>上一张</Button>
        <small className="story-gallery-index">{index + 1} / {list.length + 1}</small>
        <Button size="sm" onClick={() => step(1)}>下一张</Button>
      </div>}
      <div className="story-gallery-actions">
        <div className="story-row story-wrap">
          {canSetCover && <Button size="sm" disabled={!!session.pending} busy={busy}
            onClick={() => request(() => session.edit({ kind: 'cover', asset: candidate.id }))}>设为封面</Button>}
          {canSetRef && <Button size="sm" disabled={!!session.pending || selected === candidate.id} busy={busy} onClick={async () => {
            if (!await confirm(referenceConsent(models, painter))) return;
            await request(async () => {
              await session.edit({ kind: 'settings', options: { ...story.options, artReference: { asset: candidate.id, painter } } });
              mark(candidate.id);
            });
          }}>{selected === candidate.id ? '已设为参考' : '设为画风参考'}</Button>}
          {canPaintCover && <Button size="sm" busy={busy} disabled={!!session.pending || story.painting > 0}
            onClick={() => request(() => session.paint({ kind: 'cover' }))}>绘制本卷封面</Button>}
          {candidate && <Button size="sm" icon="trash" variant="ghost" className="story-danger-button"
            disabled={!!session.pending || story.painting > 0 || busy}
            onClick={async () => {
              if (!await confirm({
                title: '删除这张图片？',
                description: '删除后无法恢复，但不会影响正文内容。',
                tone: 'danger',
                confirmLabel: '删除此图',
              })) return;
              await request(async () => {
                await session.edit({ kind: 'delete-artwork', asset: candidate.id });
                view('');
              });
            }}>删除此图</Button>}
        </div>
        {!story.options.painter ? <Button icon="settings" variant="primary" onClick={() => open('阅读设置')}>选择绘影服务</Button>
          : <Button icon="image" variant="primary" busy={busy} disabled={!!session.pending || story.painting > 0}
            onClick={() => request(async () => {
              if (item?.kind === 'cover') await session.paint({ kind: 'cover' });
              else await session.paint(scene ? { kind: 'scene', frame: item.frame, turnId: item.turnId } : { kind: 'scene' });
              view('');
            })}>{item?.kind === 'cover' ? '重绘当前卷封面' : scene || exact ? '重绘此画面' : '绘制当前分镜'}</Button>}
      </div>
    </div>
    {story.painting > 0 && <div className="story-row"><small role="status">后台绘影中 · 共 {story.painting} 张，关闭画册后继续</small>
      <Button size="sm" onClick={() => request(session.stopPainting)}>停止绘影</Button></div>}
    {(problem || story.imageError) && <p role="alert">{problem || story.imageError}</p>}
    <Disclosure title="查看绘影用量" description={'绘影 ' + story.costs.images + ' 次'} defaultOpen={false}><Usage story={story} /></Disclosure>
  </>;
}

export function StoryPanel(props: Props) {
  const { panel, term, open, close, session, end, complete } = props;
  const { story, book } = session;
  const edits = useEditGate();
  const [wide, expand] = useState(false);
  const memory = useArchive();
  const [at, target] = useArchiveValue('location', undefined);
  const [searching, search] = useArchiveValue('searching', false);
  const history = panel === '历史记录';
  const gallery = panel === '画册';
  const editable = !session.pending && !story.nextAfter && complete && book.index === book.end && end === book.frames[book.index].text.length;
  const world = editable || session.pending ? story.world : story.previousWorld ?? story.world;
  const info = { session, world, editable, term };
  const recordPanel = ['人物', '世界书', '卷册', '脉络'].includes(panel);
  const displayTitle = panel === '人物速览' ? '人物' : panel === '历史记录' ? '历史' : panel === '阅读设置' ? '设置' : panel;

  const page = useRef<HTMLDivElement>(null);
  const { positions } = memory;
  useLayoutEffect(() => {
    const host = page.current;
    if (!host || history) return;
    host.scrollTop = term ? 0 : positions.get(panel) ?? 0;
  }, [panel, term, history, positions]);

  async function canLeave() {
    if (!await edits.check()) return false;
    if (!history && page.current) positions.set(panel, page.current.scrollTop);
    return true;
  }
  async function requestSwitch(next: Panel, name?: string) {
    if (next === panel && !name) return;
    if (await canLeave()) open(next, name);
  }
  function locate(next?: Location) {
    delete memory.history;
    target(next);
    search(false);
  }
  async function read(number: number, turn?: PassageTarget) {
    if (!await canLeave()) return;
    locate({ number, turn });
    open('历史记录');
  }

  return <StoryEdits.Provider value={edits.slot}>
    {edits.dialog}
    <Modal open headerClassName="story-archive-header" title={displayTitle} onClose={async () => { if (await canLeave()) close(); }} eyebrow={book.title}
      backdropClassName="story-drawer"
      className={wide ? 'story-drawer-panel story-wide' : 'story-drawer-panel'}
      headerExtra={<Button size="sm" icon="expand" onClick={() => expand(!wide)}>{wide ? '收起' : '展开'}</Button>}>
      <DrawerTabs active={panel} onSelect={next => { void requestSwitch(next); }} />
      <div key={panel} ref={page} className={'ui-modal-content ' + (history ? 'story-history-wrap' :
        'story-drawer-body story-stack' + (gallery ? ' story-gallery' : ''))}>
        {!editable && recordPanel && <small>显示已读经历。读完本轮后可编辑资料。</small>}
        {history && <StoryHistory at={at} locate={locate} searching={searching} search={search}
          session={session} end={end}
          lookup={name => { void requestSwitch(book.people?.includes(name) ? '人物速览' : '世界书', name); }} />}
        {(panel === '人物' || panel === '人物速览') && <People {...info} quick={panel === '人物速览'}
          details={name => { void requestSwitch('人物', name); }} onOpenSettings={() => { void requestSwitch('阅读设置'); }} />}
        {panel === '世界书' && <WorldBook {...info} check={edits.check} />}
        {panel === '脉络' && <Threads {...info} read={read} />}
        {panel === '卷册' && <Volumes {...info} chronicle={props.chronicle} read={read} />}
        {gallery && <Gallery {...props} open={(next, name) => { void requestSwitch(next, name); }} />}
        {panel === '阅读设置' && <Settings {...props} />}
      </div>
    </Modal>
  </StoryEdits.Provider>;
}
